# Telling `ambiguous` candidates apart in the compact chain

A compact chain names each method call with its store's name, `shipInspector.refuel > fleet.refuel`. When two candidates of an `ambiguous` cause have the same chain, `list_entries` prints the same string twice. It doesn't switch to instance ids or add the calls' arguments.

## Why this is out of scope

`get_entry` on the change already tells the candidates apart. It lists each one's calls with the store instance and the arguments:

```
shipInspector#1.refuel("ship-11") > fleet#1.refuel("ship-11")
shipInspector#2.refuel("ship-12") > fleet#1.refuel("ship-12")
```

(Shortened: the answer gives `store`, `method` and `args` as fields.)

Instance ids in the chain would only solve half of it. When one instance makes both calls, the ids are the same too, and only the arguments differ. Arguments can be any size, and a list answer is capped (ADR 30), so they stay in `get_entry`.

A chain that prints ids only when two candidates match would also come in two forms. An agent copies links from chains into the `cause` filter, which takes `store.method` (ADR 16), so the filter would have to take both forms, and the tool texts would have to explain when each one appears.

Reconsider this if agents often have to open many `ambiguous` changes one by one to find the one they want.

## Prior requests

- #236: "ambiguous candidates from two instances of one store read the same"
