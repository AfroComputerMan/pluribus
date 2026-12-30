import React from "react";
import { createRoot } from "react-dom/client";
import { connect } from "./connection";
import "./app.css";
const root = createRoot(document.getElementById("root")!);
const connection = connect((view, status) =>
  root.render(
    view ? (
      <main>
        {view.meta.name}
        {view.runs.map((r) => (
          <p key={r.id}>
            {r.title} · {r.stage}
          </p>
        ))}
      </main>
    ) : (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          connection.pair(location.origin, e.currentTarget.code.value);
        }}
      >
        <input name="code" type="password" />
        <button>Pair</button>
        {status}
      </form>
    ),
  ),
);
connection.visit("runs");
