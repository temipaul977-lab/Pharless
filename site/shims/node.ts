// Browser stand-ins for the few Node APIs the shared agent code touches. The site never writes files
// (evidenceDir is null) and never reads .env, so these only need to exist.
export const appendFileSync = () => {};
export const mkdirSync = () => {};
export const existsSync = () => false;
export const readFileSync = () => {
  throw new Error("no file system in the browser");
};
export const resolve = (...p: string[]) => p.join("/");
export const dirname = (p: string) => p;
export const join = (...p: string[]) => p.join("/");
export const fileURLToPath = (u: string | URL) => String(u);
export const config = () => ({});
export default { config };
