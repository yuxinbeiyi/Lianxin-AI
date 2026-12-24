import { useEffect, useState, type ReactNode } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { Save, X } from "lucide-react";
import { lianxinApi, type PetSettingsState, type PetSettingsValues } from "../services/lianxinApi";
import "../styles/pet-settings.css";

const DEFAULTS: PetSettingsValues = {
  fontSize: 12, fontBold: false, typingSpeed: 40, panelWidth: 360, panelHeight: 300,
  panelOpacity: 92, spriteScale: 100, live2dInteractionLanguage: false, live2dTouchMemory: true, live2dTouchStats: true, autoShowDialog: true, faceDelegate: "cpu", faceMimicGain: 150, live2dTrackingRange: 420, live2dBubbles: true, live2dChatFeedback: true,
};

function Card({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return <section className="global-settings-card"><header><h3>{title}</h3>{hint && <p>{hint}</p>}</header>{children}</section>;
}
function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return <label className="global-settings-toggle"><span><strong>{label}</strong></span><input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} /><i aria-hidden="true" /></label>;
}
function NumberField({ label, value, min, max, unit, onChange }: { label: string; value: number; min: number; max: number; unit: string; onChange: (value: number) => void }) {
  return <label className="global-settings-field"><span>{label}</span><input type="number" min={min} max={max} value={value} aria-label={label} onChange={(event) => onChange(Math.max(min, Math.min(max, Number(event.target.value) || min)))} /><b>{unit}</b></label>;
}
function SliderField({ label, value, min, max, step, unit, onChange }: { label: string; value: number; min: number; max: number; step: number; unit: string; onChange: (value: number) => void }) {
  return <label className="global-settings-field"><span>{label}</span><input type="range" min={min} max={max} step={step} value={value} aria-label={label} onChange={(event) => onChange(Math.max(min, Math.min(max, Number(event.target.value) || min)))} /><b>{value}{unit}</b></label>;
}

export function PetSettingsPanel({ onClose }: { onClose: () => void }) {
  const [values, setValues] = useState<PetSettingsValues>(DEFAULTS);
  const [triggers, setTriggers] = useState<Record<string, string>>({});
  const [state, setState] = useState<PetSettingsState | null>(null);
  const [notice, setNotice] = useState("正在读取 Live2D 设置…");
  const [error, setError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    void lianxinApi.petSettings().then((result) => {
      if (!live) return;
      setState(result);
      setValues({ ...DEFAULTS, ...result.values });
      setTriggers(result.triggers);
      setNotice("Live2D 设置已载入");
    }).catch((cause) => {
      if (!live) return;
      setError(String(cause));
      setNotice("Live2D 设置读取失败");
    });
    const listening = listen<boolean>("live2d-language-changed", ({ payload }) => {
      if (live) setValues((current) => ({ ...current, live2dInteractionLanguage: payload }));
    });
    return () => { live = false; void listening.then((off) => off()).catch(() => undefined); };
  }, []);

  const patch = <K extends keyof PetSettingsValues>(key: K, value: PetSettingsValues[K]) => setValues((current) => ({ ...current, [key]: value }));

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const saved = await lianxinApi.savePetSettings({ values, triggers });
      setState(saved);
      setValues(saved.values);
      setTriggers(saved.triggers);
      await emit("pet-settings-updated").catch(() => undefined);
      onClose();
    } catch (cause) {
      setError(String(cause));
      setNotice("保存失败，请检查错误后重试");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="global-settings-overlay">
      <section className="global-settings-shell" role="dialog" aria-modal="true" aria-labelledby="pet-settings-title">
        <header className="global-settings-header">
          <div>
            <span className="eyebrow">桌面陪伴</span>
            <h2 id="pet-settings-title">Live2D 设置</h2>
            <p>设置保存后立即应用。</p>
          </div>
          <button data-settings-close className="global-settings-close" onClick={onClose} aria-label="关闭 Live2D 设置"><X /></button>
        </header>
        <main className="global-settings-content">
          <Card title="外观与对话" hint="字号、逐字速度与气泡大小会立即作用于聊天气泡；角色缩放作用于 Live2D。">
            <NumberField label="字体大小" value={values.fontSize} min={8} max={24} unit="pt" onChange={(value) => patch("fontSize", value)} />
            <Toggle label="字体加粗" checked={values.fontBold} onChange={(value) => patch("fontBold", value)} />
            <NumberField label="逐字速度" value={values.typingSpeed} min={5} max={200} unit="ms/字" onChange={(value) => patch("typingSpeed", value)} />
            <NumberField label="面板透明度" value={values.panelOpacity} min={30} max={100} unit="%" onChange={(value) => patch("panelOpacity", value)} />
            <NumberField label="角色显示比例" value={values.spriteScale} min={50} max={300} unit="%" onChange={(value) => patch("spriteScale", value)} />
            <NumberField label="面板宽度" value={values.panelWidth} min={240} max={900} unit="px" onChange={(value) => patch("panelWidth", value)} />
            <NumberField label="面板高度" value={values.panelHeight} min={200} max={900} unit="px" onChange={(value) => patch("panelHeight", value)} />
            <Toggle label="收到莲心消息时自动显示对话框" checked={values.autoShowDialog} onChange={(value) => patch("autoShowDialog", value)} />
            <p className="memory-note">启动/隐藏快捷键：Ctrl+Alt+X（全局热键）。</p>
          </Card>
          <Card title="Live2D 摄像头推理" hint="面部追踪可切 CPU / GPU；保存后自动重启摄像头追踪，不重载角色。GPU 不可用或太慢时会自动回退 CPU。">
            <label className="global-settings-field">
              <span>推理后端</span>
              <select value={values.faceDelegate} onChange={(event) => patch("faceDelegate", event.target.value as PetSettingsValues["faceDelegate"])}>
                <option value="cpu">CPU</option>
                <option value="gpu">GPU</option>
              </select>
            </label>
            <NumberField label="模仿幅度" value={values.faceMimicGain} min={50} max={300} unit="%" onChange={(value) => patch("faceMimicGain", value)} />
          </Card>
          <Card title="Live2D 鼠标追踪" hint="数值表示窗口边缘向外仍会注视鼠标的像素距离；越大追踪范围越广。默认 420px 为原有行为，设为 0 则只在窗口内追踪。保存后立即生效。">
            <SliderField label="鼠标追踪距离" value={values.live2dTrackingRange} min={0} max={3000} step={20} unit="px" onChange={(value) => patch("live2dTrackingRange", value)} />
          </Card>
          <Card title="Live2D 头顶气泡" hint="控制莲心头顶的符号气泡：随动作/聊天情绪自动浮现，也可在右键菜单里手动点选。关闭后气泡立即隐藏。">
            <Toggle label="启用 Live2D 气泡表情" checked={values.live2dBubbles} onChange={(value) => patch("live2dBubbles", value)} />
          </Card>
          <Card title="交互与对话" hint="开启交互反馈语言后，点击或摸头可能调用当前聊天模型。回复只在聊天面板短暂显示，不保存到历史。">
            <Toggle label="交互反馈语言" checked={values.live2dInteractionLanguage} onChange={(value) => patch("live2dInteractionLanguage", value)} />
            <Toggle label="启用对话表情反馈" checked={values.live2dChatFeedback} onChange={(value) => patch("live2dChatFeedback", value)} />
          </Card>
          <Card title="互动与记忆" hint="默认开启。短期记忆仅留在内存中，相关提问和互动回复会把摘要交给当前聊天模型。统计保存在本机，明细留 30 天，片段留 90 天，日汇总长期保留。">
            <Toggle label="短期互动记忆（30 分钟）" checked={values.live2dTouchMemory} onChange={(value) => patch("live2dTouchMemory", value)} />
            <Toggle label="记录互动统计到数据潮汐" checked={values.live2dTouchStats} onChange={(value) => patch("live2dTouchStats", value)} />
            {confirmClear ? <div>
              <p>将删除 Live2D 互动记忆、统计、片段及对应成就和旅程，无法撤销。聊天与头像互动不受影响。</p>
              <button className="secondary" onClick={() => setConfirmClear(false)}>保留记录</button>
              <button className="secondary" disabled={saving} onClick={async () => {
                setSaving(true);
                try {
                  await lianxinApi.clearTouches();
                  setError(""); setNotice("Live2D 互动记录已清除"); setConfirmClear(false);
                } catch { setError("清除失败，请重试"); } finally { setSaving(false); }
              }}>确认清除</button>
            </div> : <button className="secondary" onClick={() => setConfirmClear(true)}>清除 Live2D 互动记录</button>}
          </Card>
          <Card title="行为动作触发" hint="根据聊天事件选择角色状态，具体表情由 Live2D 播放器控制。">
            {(state?.triggerItems ?? []).map((item) => (
              <label className="global-settings-field" key={item.key}>
                <span>{item.label}</span>
                <select value={triggers[item.key] ?? state?.defaults[item.key] ?? "idle"} onChange={(event) => setTriggers((current) => ({ ...current, [item.key]: event.target.value }))}>
                  {(state?.selectableStates ?? []).map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                </select>
              </label>
            ))}
          </Card>
        </main>
        <footer className="global-settings-footer">
          <p role="status" aria-live="polite" className={error ? "global-settings-error" : ""}>{error || notice}</p>
          <button className="secondary" onClick={onClose}>取消</button>
          <button className="primary" disabled={saving || !state} onClick={() => void save()}>{saving ? "保存中…" : <><Save size={15} />保存设置</>}</button>
        </footer>
      </section>
    </div>
  );
}
