import type { Factory, Run } from "../../packages/protocol";
export function sample(tick: number): Factory {
  const stages = ["Intake", "Build", "Review", "Release"];
  const titles = [
    "Confirm the receipt layout",
    "Keep draft orders offline",
    "Restore keyboard navigation",
    "Sort invoices by due date",
    "Export the activity log",
    "Retry interrupted uploads",
    "Add tax to invoice totals",
    "Hide archived projects",
    "Remember table density",
  ];
  const runs = titles.map((title, i): Run => {
    const step = i === 0 ? 0 : i === 1 ? 1 + (tick % 2) : i === 2 ? 2 : 3;
    const waiting =
      i === 0
        ? "Which address should appear on receipts?"
        : i === 2
          ? "Review the focus order before release."
          : undefined;
    return {
      id: String(i + 1),
      title,
      waiting,
      stage: stages[step]!,
      lane: "Web",
      ...(i === 1
        ? {
            branch: "issue-2-offline-orders",
            ci: step === 1 ? "PENDING" : "SUCCESS",
            note:
              step === 1
                ? "Reproduced the lost draft after a reload. Testing a local save."
                : "The draft now survives a reload. Ready for review.",
          }
        : {}),
      events: stages.slice(0, step + 1).map((stage, j) => ({
        stage,
        text:
          j === step && waiting
            ? waiting
            : ["Request accepted", "Changes prepared", "Checks completed", "Published"][j]!,
        gate: j === step && !!waiting,
      })),
      ...(step === 3
        ? {
            merged: new Date(Date.now() - i * 86400000).toISOString().slice(0, 10),
            cost: i * 1.42,
            hours: i / 4,
            turns: i + 2,
            handovers: i % 2,
          }
        : {}),
    };
  });
  return {
    name: "Orchard · Sample",
    stages,
    edges: [
      ["Intake", "Build"],
      ["Build", "Review"],
      ["Review", "Release"],
    ],
    runs,
  };
}
