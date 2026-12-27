import { useLayoutEffect, useRef } from 'react';

/** Keep callbacks current without replacing an editor and its undo history.
 * A newly created model also needs the latest text and display options. */
export function useEditorInputs<T>(inputs: T) {
  const current = useRef(inputs);
  useLayoutEffect(() => { current.current = inputs; }, [inputs]);
  return current;
}
