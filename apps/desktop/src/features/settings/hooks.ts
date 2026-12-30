import { useCallback, useState } from "react";

/**
 * Minimal mutation wrapper for settings writers: tracks one mutation's
 * pending state and forwards the submitted variables to `onSettled`.
 *
 * Persistence itself lives in the store's `saveSettings` action, handed in
 * as the settle callback, so the hook never writes settings on its own.
 */
interface SettingsMutationOptions<TVariables> {
  /** Called once the mutation settles; receives the submitted variables. */
  onSettled?: (variables: TVariables) => void | Promise<void>;
}

interface SettingsMutation<TVariables> {
  isPending: boolean;
  mutate: (
    variables: TVariables,
    options?: SettingsMutationOptions<TVariables>,
  ) => Promise<void>;
}

export function useSettingsMutation<TVariables>(): SettingsMutation<TVariables> {
  const [isPending, setIsPending] = useState(false);

  const mutate = useCallback(
    async (
      variables: TVariables,
      options?: SettingsMutationOptions<TVariables>,
    ) => {
      setIsPending(true);
      try {
        await options?.onSettled?.(variables);
      } catch (error) {
        // Toggle saves render no error surface; keep the failure observable
        // without turning it into an unhandled rejection.
        console.warn("Could not persist settings change", error);
      } finally {
        setIsPending(false);
      }
    },
    [],
  );

  return { isPending, mutate };
}
