const envObj: Record<string, any> = (window as any)["ENV"] || {};

export const Config = {
    title: (envObj.VITE_APP_TITLE as string) || "HexDeep",
    host: (envObj.VITE_APP_HOST as string) || window.location.hostname || "",
};