import Lake
open Lake DSL

package FlatpackTables where
  leanOptions := #[
    ⟨`autoImplicit, false⟩,
    ⟨`warningAsError, true⟩
  ]

@[default_target]
lean_lib FlatpackTables where
  roots := #[`FlatpackTables]
