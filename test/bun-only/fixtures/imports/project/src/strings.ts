// import { id } from "cel-js";  <- a comment, not an import
import { id } from "cel-js";

const plain = "cel-js";
const template = `import x from "cel-js"`;
const regex = /from "cel-js"/;
export const strings = { plain, template, regex: regex.source, id };
