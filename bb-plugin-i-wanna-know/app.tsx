import { useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_useRpcQuery,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./src/rpc.ts";
import { InterpreterPage } from "./src/InterpreterPage.tsx";
import "./src/interpreter.css";

function Page() {
  const rpc = useRpc<typeof rpcContract>();
  const { data, error } = experimental_useRpcQuery({ contract: rpcContract, method: "snapshot", input: null });
  const connection = useRealtimeConnectionState();
  return <InterpreterPage snapshot={data} connectionError={Boolean(error) || connection === "reconnecting"}
    catchUp={generation => rpc.call("analyze", { ids: [], mode: "catchup", question: "", generation })}
    api={{
      list: query => rpc.call("history", { query }),
      read: id => rpc.call("readHistory", { id }),
      revise: (id, revision, edits) => rpc.call("reviseHistory", { id, revision, edits }),
      analyze: (ids, mode, question) => rpc.call("analyze", { ids, mode, question }),
    }}
    fullExport={(generation, format, view, hideEnglish) => rpc.call("fullExport", { generation, format, view, hideEnglish })}
    save={(generation) => rpc.call("saveTranscript", { generation })}
    send={(command) => rpc.call("command", command)} reconnect={() => rpc.call("reconnect", null)} />;
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "interpreter", title: "I wanna know", icon: "Languages", path: "interpreter", component: Page });

  let toggleCompact: (() => Promise<void>) | undefined;
  function PaletteConnection() {
    const rpc = useRpc<typeof rpcContract>();
    const [message, setMessage] = useState("");
    useEffect(() => {
      let active = true;
      toggleCompact = async () => {
        try {
          const reply = await rpc.call("command", { cmd: "toggleOverlay" });
          if (active) setMessage(reply.ok ? "" : reply.message ?? "Compact captions could not be toggled.");
        } catch {
          if (active) setMessage("BB could not reach the interpreter.");
        }
      };
      return () => {
        active = false;
        toggleCompact = undefined;
      };
    }, [rpc]);
    useEffect(() => {
      if (!message) return;
      const timer = setTimeout(() => setMessage(""), 5000);
      return () => clearTimeout(timer);
    }, [message]);
    return message ? <div className="iwk-palette-status" role="status">{message}</div> : null;
  }

  app.slots.experimental_appOverlay({ id: "palette-connection", component: PaletteConnection });
  app.commands.register({
    id: "toggle-compact",
    title: "I wanna know - Toggle compact captions",
    isAvailable: () => Boolean(toggleCompact),
    run: async () => { await toggleCompact?.(); },
  });
});
