import { version } from "npm:/isodep@2";
import { dual } from 'jsr:/@fix/dual@2.0.0';
export { sub } from "jsr:@fix/dual@2.0.0/sub";

const { extra } = await import("npm:isodep@2/extra");
export const b = { version, extra, dual };
