import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { addBuild } from "@/data/add-build";
import { onServerEvent } from "@/data/live";
import { get } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { Build } from "@/types/apps";

interface Chosen {
  build: Build | null;
  /** A file on its way to the server, or a link the server looks at. */
  adding: { name: string; percent: number | null } | null;
  error: string | null;
}

const NOTHING: Chosen = { build: null, adding: null, error: null };

/** The build a new test gets, from a file, a link or the saved apps. */
export function useChosenBuild() {
  const { t } = useTranslation();
  const [chosen, setChosen] = useState<Chosen>(NOTHING);
  /** Only the last thing somebody chose counts. */
  const turn = useRef(0);

  const choose = useCallback(
    async (
      name: string,
      work: (progress: (fraction: number) => void) => Promise<Build>,
    ) => {
      const mine = ++turn.current;
      const show = (next: Chosen) => {
        if (mine === turn.current) setChosen(next);
      };
      show({ ...NOTHING, adding: { name, percent: null } });
      try {
        const build = await work((fraction) =>
          show({
            ...NOTHING,
            adding: { name, percent: Math.floor(fraction * 100) },
          }),
        );
        show({ ...NOTHING, build });
      } catch (problem) {
        show({ ...NOTHING, error: errorText(t, problem) });
      }
    },
    [t],
  );

  const id = chosen.build?.id;
  useEffect(() => {
    if (!id) return;
    const stops = [
      onServerEvent("build.changed", (build) => {
        if (build.id !== id) return;
        setChosen((old) => (old.build?.id === id ? { ...old, build } : old));
      }),
      onServerEvent("build.deleted", (gone) => {
        if (gone.id === id) setChosen(NOTHING);
      }),
    ];
    return () => stops.forEach((stop) => stop());
  }, [id]);

  return {
    ...chosen,
    addFiles: useCallback(
      (files: File[]) =>
        choose(files[0]!.name, (progress) => addBuild(files, progress)),
      [choose],
    ),
    addLink: useCallback(
      (link: string) => choose(link, () => addBuild(link)),
      [choose],
    ),
    pick: useCallback(
      (build: string, name: string) =>
        choose(name, () => get(`/builds/${build}`, Build)),
      [choose],
    ),
    clear: useCallback(() => {
      turn.current++;
      setChosen(NOTHING);
    }, []),
  };
}
export type ChosenBuild = ReturnType<typeof useChosenBuild>;
