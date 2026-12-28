/** Does the work for every item, a few at the same time. */
export async function pool(jobs, items, work) {
  const waiting = [...items];
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      while (waiting.length) await work(waiting.shift());
    }),
  );
}
