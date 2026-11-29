import Lake
open Lake DSL

package FlatpackTables where
  leanOptions := #[
    ⟨`autoImplicit, false⟩
  ]

@[default_target]
lean_lib FlatpackTables where
  roots := #[`FlatpackTables]
