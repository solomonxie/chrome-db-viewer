// Settings → Connections: the order connections are listed in (popup and connection pickers),
// set by dragging a row or with its ↑↓ buttons, inside each group; and whether the demo is shown.

import { useEffect, useState } from "react";
import { loadShowDemo, saveShowDemo } from "../lib/demoSetting";
import { listConnections, moveConnection, type SavedConnection } from "../lib/connections";
import { ConnGroupHeader, groupConnections, ReadOnlyMark, subtitleOf } from "../components/ConnectionPicker";
import { isDemo } from "../demo/demoDriver";
import { EngineBadge } from "../components/ui";
import { Icon } from "../components/Icon";
import { ENV_VAR } from "../lib/format";

export function ConnectionsSection() {
  const [show, setShow] = useState<boolean | null>(null);
  const [conns, setConns] = useState<SavedConnection[] | null>(null);
  const [drag, setDrag] = useState<{ id: string; over: number } | null>(null);
  useEffect(() => {
    void loadShowDemo().then(setShow);
    void listConnections().then((cs) => setConns(cs.filter((c) => !isDemo(c))), () => setConns([]));
  }, []);
  const toggle = (on: boolean) => {
    setShow(on);
    void saveShowDemo(on);
  };
  const move = async (id: string, to: number) => {
    if (!conns) return;
    const next = await moveConnection(conns, id, to);
    if (next) setConns(next);
  };
  const groups = groupConnections(conns ?? []);

  return (
    <section id="settings-connections">
      <h2>Connections</h2>
      {!!conns?.length && (
        <>
          <p className="muted" style={{ margin: 0, fontSize: 14 }}>
            The order connections are listed in, in the toolbar popup and the connection switcher. Drag a row or use its arrows; groups stay A–Z. A connection with no group of its own is listed under its engine.
          </p>
          <div className="conn-order" aria-label="Connection order">
            {groups.map((g) => (
              <div key={g.group} role="list" aria-label={g.group}>
                <ConnGroupHeader group={g.group} driver={g.driver} className="conn-order-group" />
                {g.conns.map((c, i) => (
                  <div
                    key={c.id}
                    role="listitem"
                    data-id={c.id}
                    className={
                      "conn-order-row" +
                      (drag?.id === c.id ? " dragging" : "") +
                      (drag && drag.id !== c.id && drag.over === i && g.conns.some((x) => x.id === drag.id) ? " drop" : "")
                    }
                    style={{ ["--envc" as string]: ENV_VAR[c.env] }}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", c.id);
                      setDrag({ id: c.id, over: i });
                    }}
                    onDragOver={(e) => {
                      if (!drag || !g.conns.some((x) => x.id === drag.id)) return;
                      e.preventDefault();
                      if (drag.over !== i) setDrag({ ...drag, over: i });
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (drag) void move(drag.id, i);
                      setDrag(null);
                    }}
                    onDragEnd={() => setDrag(null)}
                  >
                    <span className="conn-order-grip" aria-hidden title="Drag to reorder">
                      ⋮⋮
                    </span>
                    <EngineBadge driver={c.driver} />
                    <span className="conn-order-name">
                      <b>{c.name}</b>
                      <small className="faint">{subtitleOf(c)}</small>
                    </span>
                    {c.readOnly ? <ReadOnlyMark /> : <span />}
                    <span className="cpick-env" title={c.env}>
                      <span className="envdot" aria-hidden />
                    </span>
                    <button className="btn sm ghost" aria-label={`Move ${c.name} up`} disabled={i === 0} onClick={() => void move(c.id, i - 1)}>
                      <Icon name="chevron-down" className="ico sm flip" />
                    </button>
                    <button className="btn sm ghost" aria-label={`Move ${c.name} down`} disabled={i === g.conns.length - 1} onClick={() => void move(c.id, i + 1)}>
                      <Icon name="chevron-down" className="ico sm" />
                    </button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </>
      )}
      <label className="switch">
        <input type="checkbox" checked={show ?? true} disabled={show === null} onChange={(e) => toggle(e.target.checked)} aria-label="Show the demo connection" />
        <span>
          <b>Show the demo connection</b>
          <br />
          <small className="muted">A built-in sample database to try dbui with, listed under Demo in the toolbar popup.</small>
        </span>
      </label>
    </section>
  );
}
