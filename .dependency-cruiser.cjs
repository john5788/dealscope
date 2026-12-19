// Module boundaries (design §4, "Module boundaries"). Dependencies point one way.
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "domain-depends-on-nothing",
      comment: "domain/ is pure logic: it may import only domain/ and npm packages.",
      severity: "error",
      from: { path: "^src/domain/" },
      to: { path: "^src/", pathNot: "^src/domain/" },
    },
    {
      name: "sources-only-domain",
      severity: "error",
      from: { path: "^src/sources/" },
      to: { path: "^src/", pathNot: "^src/(domain|sources)/" },
    },
    {
      name: "db-only-domain",
      severity: "error",
      from: { path: "^src/db/" },
      to: { path: "^src/", pathNot: "^src/(domain|db)/" },
    },
    {
      name: "services-layer",
      comment: "services/, catalog/ and auth/ sit on domain, sources and db.",
      severity: "error",
      from: { path: "^src/(services|catalog|auth)/" },
      to: { path: "^src/", pathNot: "^src/(domain|sources|db|services|catalog|auth)/" },
    },
    {
      name: "ops-only-services",
      severity: "error",
      from: { path: "^src/ops/" },
      to: { path: "^src/(db|sources|api|mcp|ui)/" },
    },
    {
      name: "adapters-only-ops",
      comment:
        "api/ and mcp/ are built from ops/ only; never db/, sources/, services/ or each other.",
      severity: "error",
      from: { path: "^src/(api|mcp)/" },
      to: { path: "^src/", pathNot: "^src/(domain|ops)/|^src/$1/" },
    },
    {
      name: "ui-talks-to-api-only",
      comment:
        "The web UI runs in the browser and reaches the server through /api only: at runtime it imports only ui/ and pure domain/ code.",
      severity: "error",
      from: { path: "^src/ui/" },
      to: { path: "^src/", pathNot: "^src/(ui|domain)/", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "ui-types-from-the-registry",
      comment:
        "Type-only imports may also come from ops/ (the registry's per-operation input and output types, design §4); they're erased from the bundle.",
      severity: "error",
      from: { path: "^src/ui/" },
      to: { path: "^src/", pathNot: "^src/(ui|domain|ops)/" },
    },
    {
      name: "not-to-dev-dependencies",
      severity: "error",
      from: { path: "^src/" },
      to: { dependencyTypes: ["npm-dev"], dependencyTypesNot: ["type-only"] },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      extensions: [".ts", ".js", ".json", ".sql", ".html", ".css"],
    },
  },
};
