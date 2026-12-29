// Give a staff account a 3-4 digit official ID (100-9999) in place of its 9-digit profile ID, or put a regular one back:
//   bun src/db/setOfficialId.ts <current profile ID or display name> <100-9999|none>
import { findUserByRef } from "../services/auth";
import { setOfficialId } from "../services/specialIds";

const [ref, idArg] = process.argv.slice(2);
if (!ref || !idArg || !(idArg === "none" || /^\d{3,4}$/.test(idArg))) {
  console.error("usage: bun src/db/setOfficialId.ts <current profile ID or display name> <100-9999|none>");
  process.exit(1);
}
try {
  const u = await findUserByRef(ref);
  const row = await setOfficialId(u.id, idArg === "none" ? null : Number(idArg));
  console.log(`${row.displayName}: ID ${u.publicId} -> ${row.publicId}`);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
process.exit(0);
