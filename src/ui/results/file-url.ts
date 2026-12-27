import { createContext, useContext } from "react";
import { artifactUrl } from "@/machines/use-machine-actions";

/** Where kept files come from. A shared link has its own address for them. */
export const FileUrl = createContext(artifactUrl);

export const useFileUrl = () => useContext(FileUrl);
