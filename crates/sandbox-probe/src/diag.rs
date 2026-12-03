//! One-off diagnosis: run an arbitrary program inside the container.
//!
//! The ten fixed cases answer "does the sandbox deny what it should". This answers the
//! other question the shell wiring raised: *why* a specific program refuses to start, with
//! its own exit code and its own stderr, under a grant list the caller chooses. It exists
//! because guessing at the answer cost two attempts already.
//!
//! `SANDBOX_PROBE_GRANTS` is a `;`-separated list of directories to grant read+execute.
//! The program's own directory is always granted.

#[cfg(windows)]
pub fn run(program: &std::path::Path, arguments: &[String]) -> i32 {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE};
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Security::SECURITY_CAPABILITIES;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        OPEN_ALWAYS,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
        InitializeProcThreadAttributeList, UpdateProcThreadAttribute, WaitForSingleObject,
        CREATE_NO_WINDOW, EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST,
        PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, STARTF_USESTDHANDLES,
        STARTUPINFOEXW, STARTUPINFOW,
    };

    let container = match crate::appcontainer::container() {
        Ok(container) => container,
        Err(error) => {
            eprintln!("container: {error}");
            return 2;
        }
    };

    let mut granted = 0usize;
    let mut grant = |path: &std::path::Path| {
        if path.is_dir() {
            match crate::appcontainer::grant(&container, path, "(RX)") {
                Ok(()) => {
                    granted += 1;
                    println!("granted {}", path.display());
                }
                Err(error) => println!("grant failed {}: {error}", path.display()),
            }
        }
    };
    if let Some(parent) = program.parent() {
        grant(parent);
    }
    if let Some(list) = std::env::var_os("SANDBOX_PROBE_GRANTS") {
        for entry in std::env::split_paths(&list) {
            grant(&entry);
        }
    }
    println!("grants applied: {granted}");

    let root = std::env::var_os("SANDBOX_PROBE_ROOT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    let _ = std::fs::create_dir_all(&root);
    let stdout_path = root.join("diag-stdout.txt");
    let stderr_path = root.join("diag-stderr.txt");
    let _ = std::fs::remove_file(&stdout_path);
    let _ = std::fs::remove_file(&stderr_path);

    unsafe {
        let mut attributes: SECURITY_ATTRIBUTES = std::mem::zeroed();
        attributes.nLength = std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32;
        attributes.bInheritHandle = 1;
        let stdout_handle: HANDLE = CreateFileW(
            wide(stdout_path.as_os_str()).as_ptr(),
            FILE_GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &attributes,
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        );
        let stderr_handle: HANDLE = CreateFileW(
            wide(stderr_path.as_os_str()).as_ptr(),
            FILE_GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &attributes,
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        );

        let mut command_line: Vec<u16> = format!("\"{}\"", program.display())
            .encode_utf16()
            .chain(arguments.iter().flat_map(|argument| {
                let quoted = if argument.contains(' ') {
                    format!(" \"{argument}\"")
                } else {
                    format!(" {argument}")
                };
                quoted.encode_utf16().collect::<Vec<u16>>()
            }))
            .collect();
        command_line.push(0);

        let mut size = 0usize;
        InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size);
        let mut buffer = vec![0u8; size];
        let list = buffer.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
        InitializeProcThreadAttributeList(list, 1, 0, &mut size);
        let mut capabilities = SECURITY_CAPABILITIES {
            AppContainerSid: container.sid,
            Capabilities: std::ptr::null_mut(),
            CapabilityCount: 0,
            Reserved: 0,
        };
        UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
            (&mut capabilities as *mut SECURITY_CAPABILITIES).cast(),
            std::mem::size_of::<SECURITY_CAPABILITIES>(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        );

        let mut startup: STARTUPINFOEXW = std::mem::zeroed();
        startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdOutput = stdout_handle;
        startup.StartupInfo.hStdError = stderr_handle;
        startup.lpAttributeList = list;

        let mut info: PROCESS_INFORMATION = std::mem::zeroed();
        let created = CreateProcessW(
            std::ptr::null(),
            command_line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
            CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
            std::ptr::null(),
            wide(std::env::current_dir().unwrap_or_default().as_os_str()).as_ptr(),
            &startup as *const STARTUPINFOEXW as *const STARTUPINFOW,
            &mut info,
        );
        DeleteProcThreadAttributeList(list);
        CloseHandle(stdout_handle);
        CloseHandle(stderr_handle);
        if created == 0 {
            println!(
                "CreateProcessW failed: {} (last error {})",
                std::io::Error::last_os_error(),
                GetLastError()
            );
            return 2;
        }
        WaitForSingleObject(info.hProcess, INFINITE);
        let mut code = 0u32;
        GetExitCodeProcess(info.hProcess, &mut code);
        CloseHandle(info.hProcess);
        CloseHandle(info.hThread);
        println!("exit code: {} (0x{code:08X})", code as i32);
        for (label, path) in [("stdout", &stdout_path), ("stderr", &stderr_path)] {
            let text = std::fs::read_to_string(path).unwrap_or_default();
            if !text.trim().is_empty() {
                println!("--- {label} ---");
                print!("{text}");
            }
        }
        code as i32
    }
}

#[cfg(windows)]
fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    let mut wide: Vec<u16> = value.encode_wide().collect();
    wide.push(0);
    wide
}
