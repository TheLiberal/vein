import handler from "./handler.cjs";
import { options } from "../../../options.js";

export const { GET, POST, PUT } = handler(options);
