import { useCallback, useLayoutEffect, useRef } from 'react';

// Memoized children keep the same handler while actions read the latest committed state.
export default function useStableCallback<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
) {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: Args) => ref.current(...args), []);
}
