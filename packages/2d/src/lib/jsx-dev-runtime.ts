import type {
  ComponentChildren,
  FunctionComponent,
  JSXProps,
  NodeConstructor,
  NodeSource,
} from './components';
import {Fragment, jsx} from './jsx-runtime';

/**
 * The JSX factory of development builds.
 *
 * @remarks
 * It is handed the place in the code where the element is written, which is
 * kept on the created node as {@link Node.creationSource}. For a function component
 * that is the place where the component is used: the node it returns is
 * created further in, by JSX of its own, but it was put on the screen here.
 */
export function jsxDEV(
  type: NodeConstructor | FunctionComponent | typeof Fragment,
  config: JSXProps,
  key?: any,
  _isStatic?: boolean,
  source?: NodeSource,
): ComponentChildren {
  const result = jsx(type, config, key);
  if (
    source &&
    type !== Fragment &&
    typeof result === 'object' &&
    result !== null &&
    !Array.isArray(result) &&
    'creationStack' in result
  ) {
    (result as {creationSource?: NodeSource}).creationSource = source;
  }
  return result;
}

export {Fragment};
