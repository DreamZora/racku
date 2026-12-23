# Storage devices

`racku/std` exports the standard connectors and the factories that mount the standard devices. In its `options`, each factory takes a `name`, which renames the device, and a `form`: `"chassis"` runs the device in a child process of its own, as [Faults in native code](faults.md#faults-in-native-code) describes. The [HTTP panel](http.md) is a standard device too.

## memkv

`memkv(options?)` provides `kv: Kv` (`kv/v1`), an in-memory store of string keys and string values: `get(key)`, `set({ key, value })`, `delete(key)`, `keys(prefix)`, and a `changed` event with the key after every `set` and every `delete` that removed a key. Entries move to the new instance during swaps and hot reloads; a restart starts empty.

In the form `chassis`, it hands over up to about a million entries. With more, its state [can't cross a process](data.md#what-crosses-a-process), so a hot swap fails with `RACK_HOOK_FAILED`, and the running instance serves on with its entries.

## sqlite

`sqlite(config, options?)` provides `sql: Sql` (`sql/v1`) on `bun:sqlite`: `query({ sql, params? })` returns rows as objects, `run({ sql, params? })` returns `{ changes, lastInsertRowid }`, and `batch([...statements])` runs statements in one transaction and rolls back if one fails. Parameters bind to positional `?` placeholders. `config.path` is relative to the base directory, missing directories are created, and file databases use WAL mode; `":memory:"` gives an in-memory database that moves to the new instance during a swap. Database errors fail with `SQL_ERROR`, with the driver's code, such as `SQLITE_CONSTRAINT_UNIQUE`, in `data.code`.

SQLite is native code, which nothing interrupts. A query that outlasts the watchdog leaves the thread of a `sled` device [stuck](faults.md#stuck-threads) until it returns. For a database with such queries, `sqlite({ path: "data/app.db" }, { form: "chassis" })` runs the device in a process of its own, which the rack ends when the watchdog bites, and the next instance opens the file again.
