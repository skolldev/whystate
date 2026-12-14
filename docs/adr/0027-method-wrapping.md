# 27. How store methods are wrapped

Status: accepted (2026-12-12)

## Decision
- `withWhyState()` is a plain feature function, `(store) => store`. It copies `store.methods`, swaps each function for a wrapper under the same name, and passes the result on to `withHooks`. The store instance then exposes the wrappers.
- It does not use `withMethods()`. That function warns when a member is overridden ("SignalStore members cannot be overridden").
- **Two guards:**
  - The causes test "replaces each method with a wrapper under its own name, without NgRx warning about overridden members" checks the mechanism against the pinned dev version.
  - In dev mode, a check in `onInit` confirms that the instance's methods are the wrappers. If they aren't, `withWhyState()` warns once that it can't wrap methods on this `@ngrx/signals` version. In that case it doesn't give ADR 15's advice to move `withWhyState()` to the end of the store. This covers whatever version the app installed. Built in #42: since NgRx never hands a feature the instance, a hidden probe member finds it as `signalStore` copies members onto it. The probe is, in dev mode, an accessor on `Object.prototype` under a private symbol. It relies on `signalStore` copying members onto the instance by assignment. If that changes, or the accessor can't be installed, the probe never learns the instance and the check goes silent rather than warning wrongly.
    - Revised in #80: a store can have two `withWhyState()` features, and the later one wraps the earlier one's wrappers, so the instance never exposes the earlier wrappers themselves. Each wrapper now remembers the method it wraps, and the check accepts its own wrapper when it finds it inside the instance's. Without this, the earlier feature warned wrongly. The causes test "gives no warning about wrapping methods when a second withWhyState() wraps the first's wrappers" covers it.
- **Version policy:**
  - Users get the peer range `^22.0.0`.
  - The dev dependency is pinned to an exact version.
  - Dependabot bumps the pin when NgRx releases, so the causes test runs against each new version before it reaches users. Set up in #41: `.github/dependabot.yml` checks weekly for `@ngrx/signals` releases in `packages/ngx-whystate` and opens a PR bumping the exact dev pin. It skips majors, and leaves the caret peer range alone because every minor already satisfies it.
  - Majors follow ADR 13.

## Why
- **The dependency is not documented.** `SignalStoreFeature` is public, but the store it receives (`stateSignals`, `props`, `methods`, `hooks`) is not exported by name. NgRx could change that shape in a minor release. The internals it depends on are in `packages/ngx-whystate/node_modules/@ngrx/signals/fesm2022/ngrx-signals.mjs`, in the `signalStore` constructor and `withHooks`. That package-local path stays the same across NgRx versions.
- **The caret range is still acceptable.** If wrapping breaks, causes come out `unknown` and a warning says why, so no wrong data is recorded. A tilde or exact range would cause peer-dependency failures on every NgRx minor, which is a high cost for a dev tool.

## Considered options
- **`withMethods()` reusing the names.** Rejected: it warns on every store.
- **A Proxy around the store instance.** Rejected: `signalStore` builds the instance, so there is nothing to wrap it in.
- **Users wrapping their own methods.** Rejected: too much friction. ADR 15 already chose a warning over replacing `signalStore`.
