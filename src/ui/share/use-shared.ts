import { useEffect, useState } from "react";
import { followShared, get, RequestFailed } from "@/lib/api";
import { Shared } from "@/types/share";

const AGAIN_MS = 2000;

/** What a link shows right now. `over` once it does not work any more. */
export function useShared(id: string) {
  const [shared, setShared] = useState<Shared | null>(null);
  const [over, setOver] = useState(false);
  const [online, setOnline] = useState(true);
  useEffect(() => {
    let gone = false;
    let stop = () => {};
    let again: ReturnType<typeof setTimeout> | undefined;
    const follow = () => {
      let broken = false;
      stop = followShared(id, {
        onNews: (news) => {
          setOnline(true);
          setShared(news);
        },
        // The stream does not say why it ended, a question does.
        onBreak: () => {
          if (broken) return;
          broken = true;
          stop();
          void look();
        },
      });
    };
    const look = async () => {
      try {
        const now = await get(`/shared/${id}`, Shared);
        if (gone) return;
        setShared(now);
      } catch (problem) {
        if (gone) return;
        const status = problem instanceof RequestFailed ? problem.status : 0;
        if ([401, 403, 404].includes(status)) return setOver(true);
        setOnline(false);
      }
      again = setTimeout(follow, AGAIN_MS);
    };
    follow();
    return () => {
      gone = true;
      clearTimeout(again);
      stop();
    };
  }, [id]);
  return { shared, over, online, setShared };
}
