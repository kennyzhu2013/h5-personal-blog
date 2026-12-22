import { useRef, useState } from "react";
import { api, downloadBackup } from "../api.js";

export default function BackupRestore({ onNotice, onError, onRestored }) {
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const inputRef = useRef(null);

  const onDownload = async () => {
    setBusy(true);
    onError("");
    try {
      const { blob, filename } = await downloadBackup();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      onNotice(`备份已开始下载：${filename}`);
    } catch (err) {
      const message = err.message || "备份失败";
      onError(message);
    } finally {
      setBusy(false);
    }
  };

  const onPick = (event) => {
    const next = event.target.files?.[0] || null;
    setFile(next);
    setConfirming(false);
    onError("");
  };

  const startConfirm = () => {
    if (!file) {
      onError("请先选择要恢复的备份文件");
      return;
    }
    setConfirming(true);
    onError("");
  };

  const onRestore = async () => {
    if (!file) {
      onError("请先选择要恢复的备份文件");
      return;
    }
    setBusy(true);
    onError("");
    try {
      const form = new FormData();
      form.set("backup", file);
      form.set("confirm", "restore");
      const data = await api.restoreBackup(form);
      const safety = data.safetyCopy ? `恢复前的数据已保存为 ${data.safetyCopy}。` : "";
      const message = `已从备份恢复，当前共 ${data.posts ?? 0} 篇文章。${safety}请用原来的后台口令继续管理。`;
      setConfirming(false);
      setFile(null);
      if (inputRef.current) inputRef.current.value = "";
      onNotice(message);
      if (onRestored) await onRestored();
    } catch (err) {
      onError(err.message || "恢复失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="topic-admin">
      <div className="topic-admin-head">
        <h2>备份与恢复</h2>
      </div>
      <p className="field-help">
        备份包含数据库、已发布文章、草稿、附件和封面，可在本机下载保存。备份不含后台口令、会话密钥和 .env 配置。
      </p>
      <div className="btn-row" style={{ marginTop: 0, marginBottom: 14 }}>
        <button className="btn" type="button" disabled={busy} onClick={onDownload}>
          {busy ? "正在处理…" : "下载备份"}
        </button>
      </div>
      <div className="file-field">
        <strong>从备份恢复</strong>
        <span>请选择此前下载的 zip 备份。恢复会覆盖当前文章、草稿、专题和附件；开始前会自动保存一份当前数据。</span>
        <label className="file-label">
          选择备份文件
          <input
            ref={inputRef}
            type="file"
            accept=".zip,application/zip"
            onChange={onPick}
          />
        </label>
        {file ? <div className="file-name">已选择：{file.name}</div> : null}
        {confirming ? (
          <div className="topic-confirm" style={{ marginTop: 10 }}>
            <p>
              确定用「{file?.name}」覆盖当前站点数据吗？当前文章、草稿、专题和附件都会被替换。恢复前会自动保存一份当前数据，便于撤回。
            </p>
            <div className="btn-row">
              <button className="btn danger" type="button" disabled={busy} onClick={onRestore}>
                {busy ? "正在恢复…" : "确认恢复"}
              </button>
              <button className="btn ghost" type="button" disabled={busy} onClick={() => setConfirming(false)}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <div className="btn-row">
            <button className="btn ghost" type="button" disabled={busy || !file} onClick={startConfirm}>
              恢复备份
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
