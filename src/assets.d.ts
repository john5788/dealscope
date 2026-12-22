// SPDX-License-Identifier: AGPL-3.0-or-later
// Files embedded at build time: as text (imported with { type: "text" }), or as files.
declare module "*.sql" {
  const text: string;
  export default text;
}
declare module "*.toml" {
  const text: string;
  export default text;
}
declare module "*.txt" {
  const text: string;
  export default text;
}
declare module "*.css" {
  const text: string;
  export default text;
}
declare module "*.md" {
  const text: string;
  export default text;
}
declare module "*.svg" {
  const text: string;
  export default text;
}
// Imported with { type: "file" }: a path, inside the compiled binary when built.
declare module "*.png" {
  const path: string;
  export default path;
}
