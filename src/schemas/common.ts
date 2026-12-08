import { z } from "zod";
import { SecretType } from "../types/index.js";

export const secretTypeSchema = z.enum([
  SecretType.API_KEY,
  SecretType.TOKEN,
  SecretType.PASSWORD,
  SecretType.CERTIFICATE,
  SecretType.OTHER,
]);
