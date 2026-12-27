/** A date and time the way the browser writes them. */
export const dateTime = (time: string) =>
  new Date(time).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

export const date = (time: string) =>
  new Date(time).toLocaleDateString(undefined, { dateStyle: "medium" });
