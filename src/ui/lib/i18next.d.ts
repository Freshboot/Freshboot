import type en from "@/locales/en.json";

// Makes a key that is not in en.json a type error.
declare module "i18next" {
  interface CustomTypeOptions {
    resources: { translation: typeof en };
  }
}
