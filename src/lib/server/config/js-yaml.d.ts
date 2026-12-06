// js-yaml ships no types and @types/js-yaml is not installed; this is the one call the declaration file uses.
declare module "js-yaml" {
  export function load(input: string): unknown;
}
