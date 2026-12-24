//! Move a file or directory's modification time, the way each platform allows.
//!
//! Two callers need this, for different reasons: the curation and integrity
//! tests need a document that *looks* a year old on disk, and `touch_document`
//! needs a restored skill to look used just now. Both want the same thing — set
//! mtime and leave everything else alone — and the platforms want different
//! syscalls.
//!
//! Windows has one route: the handle. Open the file for writing and call
//! `SetFileTime`, which is what `File::set_times` does; a directory needs an
//! attribute handle instead.
//!
//! Unix has two, and they are not interchangeable. `File::set_times` goes
//! through `futimens` on the descriptor, which sandboxed CI runners, containers
//! with a read-only upper layer and some network filesystems refuse with `EPERM`
//! even for a descriptor that may write the bytes; `utimensat` by path stamps
//! the identical file successfully. So Unix stamps by path and Windows keeps the
//! handle, and neither caller has to know which (ADR 0464).

use std::io;
use std::path::Path;
use std::time::SystemTime;

/// Set `path`'s modification time to `when`, leaving contents and access time
/// alone. Works for files and directories.
pub fn set_modified(path: &Path, when: SystemTime) -> io::Result<()> {
    #[cfg(unix)]
    {
        unix_set_modified(path, when)
    }
    #[cfg(windows)]
    {
        windows_set_modified(path, when)
    }
}

/// Stamp by path. `UTIME_OMIT` in the first slot keeps the access time as it
/// was, so a test cannot accidentally observe a read it did not make.
#[cfg(unix)]
fn unix_set_modified(path: &Path, when: SystemTime) -> io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let target = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "a path cannot contain NUL"))?;
    let (seconds, nanos) = split_unix_time(when);
    let times = [
        libc::timespec {
            tv_sec: 0,
            tv_nsec: libc::UTIME_OMIT as libc::c_long,
        },
        libc::timespec {
            tv_sec: seconds,
            tv_nsec: nanos,
        },
    ];
    // SAFETY: `target` is NUL-terminated and alive across the call, and `times`
    // points at two initialised `timespec`s, which is what `utimensat` reads.
    let status = unsafe { libc::utimensat(libc::AT_FDCWD, target.as_ptr(), times.as_ptr(), 0) };
    if status == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// `timespec` wants whole seconds plus a non-negative remainder, including for
/// instants before the epoch.
#[cfg(unix)]
fn split_unix_time(when: SystemTime) -> (libc::time_t, libc::c_long) {
    match when.duration_since(std::time::UNIX_EPOCH) {
        Ok(after) => (
            after.as_secs() as libc::time_t,
            after.subsec_nanos() as libc::c_long,
        ),
        Err(before) => {
            let gap = before.duration();
            let (mut seconds, mut nanos) = (gap.as_secs() as i64, gap.subsec_nanos() as i64);
            if nanos > 0 {
                seconds += 1;
                nanos = 1_000_000_000 - nanos;
            }
            (-seconds as libc::time_t, nanos as libc::c_long)
        }
    }
}

/// Stamp through a handle, as Windows has always required. A directory has to
/// be opened as one and written through its attribute handle; a file keeps the
/// plain write handle.
#[cfg(windows)]
fn windows_set_modified(path: &Path, when: SystemTime) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_WRITE_ATTRIBUTES,
    };

    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    if std::fs::metadata(path)?.is_dir() {
        options
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .access_mode(FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES);
    }
    options
        .open(path)?
        .set_times(std::fs::FileTimes::new().set_modified(when))
}

#[cfg(unix)]
mod tests {
    use super::*;

    #[test]
    fn a_file_takes_the_time_it_is_given() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("doc.md");
        std::fs::write(&path, "# doc\n").unwrap();

        let when = SystemTime::now() - std::time::Duration::from_secs(200 * 24 * 60 * 60);
        let wanted = std::fs::metadata(&path)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            - 200 * 24 * 60 * 60;
        set_modified(&path, when).unwrap();

        let stamped = std::fs::metadata(&path)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        // Filesystems round; a second either way is the same instant.
        assert!(stamped.abs_diff(wanted) <= 1, "{stamped} vs {wanted}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "# doc\n");
    }

    #[test]
    fn a_directory_takes_the_time_it_is_given_too() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("session");
        std::fs::create_dir(&nested).unwrap();
        let ancient = SystemTime::now() - std::time::Duration::from_secs(365 * 24 * 60 * 60);

        set_modified(&nested, ancient).unwrap();

        let stamped = std::fs::metadata(&nested).unwrap().modified().unwrap();
        assert!(stamped < SystemTime::now() - std::time::Duration::from_secs(300 * 24 * 60 * 60));
    }

    #[test]
    fn an_instant_before_the_epoch_keeps_its_sign() {
        let (seconds, nanos) = split_unix_time(std::time::UNIX_EPOCH);
        assert_eq!((seconds, nanos), (0, 0));
        let (seconds, nanos) =
            split_unix_time(std::time::UNIX_EPOCH - std::time::Duration::from_millis(1_500));
        assert_eq!((seconds, nanos), (-2, 500_000_000));
    }
}
