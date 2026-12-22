# 5. Store identity

Status: accepted (2026-12-12)

## Decision
- Every store passes a required name: `withWhyState('cart')`.
- Each instance gets an id (`cart#2`).
  - Revised in #161: ids are unique within a session, continuing across reloads of the tab: the app keeps its per-name counters in `sessionStorage` next to the session id, so after a reload the root `cart` store is `cart#2`. The daemon tells a reload from a reconnect by a page id in `hello`, records a `reload` entry and destroys the instances that died with the old page.
  - Revised in #232: a tool given a store's name rather than an instance id follows the store's instances in order, as one history, so "the settings" means what it means to the person debugging. `path_history` and `find_first` walk every instance's items and refuse a name two of whose instances were alive at once, listing the ids; `get_state` and `diff` take the instance alive at each point, or the last one if none was. `list_stores` lists live instances unless asked for destroyed ones too.
- For stores scoped to a component, the providing component's name is recorded too.
  - Revised in #253: how the name is read is now recorded here, with the undocumented behaviour it depends on. `providingComponent` in `with-whystate.ts` takes the `Injector` that `inject()` gives while the store is created, and reads the component from Angular's private fields:
    - a node injector's `_tNode` and `_lView`, with the `TView` at index 1 of the `LView`;
    - the component's definition in `TView.data`, at the `TNode`'s `directiveStart + componentOffset`, where a negative `componentOffset` means that the element hosts no component;
    - the definition's `debugInfo.className`, or `type.name` without it, as in a library compiled in partial mode. `type.name` is the compiled class's name, which can differ from the source's, such as `_CartComponent`.

    A store provided by a directive on a component's host element gets that component's name.

    A shape it doesn't recognize gives no name rather than an error, so an Angular release that moves these fields loses the name without a warning. Everything else is still recorded.

    **The guard:** two tests in `packages/ngx-whystate/src/instances.spec.ts` fail if these fields change, except the `type.name` fallback, which no test reaches because the test build always sets `debugInfo`: "tells two live instances apart, with the component that provides them", and, for `componentOffset`, "names a component that has host directives, and no component for a directive on a plain element". They run against the Angular version in the lockfile, which Dependabot doesn't bump: it follows only `@ngrx/signals` (ADR 27).

    Rejected: the `ng` debug functions, such as `ng.getComponent` and `ng.getOwningComponent`. They take an element or an instance, and the store is usually created before its component's instance exists, while that component injects it; `getOwningComponent` also gives the component whose template holds the element, not the one that provides the store. Rejected: a component name passed to `withWhyState()`. Every app would have to write it, and it would be wrong for a store that two components provide.
- Instance creation and destruction are recorded in the log.

## Why
Inferred names don't survive minification. Component-scoped stores can have many instances at once.
