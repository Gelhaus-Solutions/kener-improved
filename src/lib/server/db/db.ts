import DbImpl from "./dbimpl";
import knexOb, { workerKnexOb } from "../../../../knexfile.js";
import { appKnexConfig, ownerKnexConfig } from "./rowLevelSecurity.js";

// KENER-33: on Postgres the app's pools may connect as their own role and follow
// the request's org for row-level security; partition DDL keeps the owner.
const instance: DbImpl = new DbImpl(appKnexConfig(knexOb), appKnexConfig(workerKnexOb), ownerKnexConfig(knexOb));
export default instance;
