type Timestamp = Date | string | number;

export const date = (value: Timestamp) =>
  new Date(value).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

export const dateTime = (value: Timestamp) =>
  date(value) +
  ", " +
  new Date(value).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

export function retroTitle({ title, at }: { title: string; at: string }) {
  return (
    title.replace(/[, ·:–—-]+(?:\d{4}-\d{2}-\d{2}|\d{1,2} [A-Za-z]+ \d{4}).*$/, "") +
    " · " +
    dateTime(at)
  );
}
