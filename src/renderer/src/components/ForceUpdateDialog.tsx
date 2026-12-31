import { useEffect, useRef, useState } from "react";
import { Button, Modal, ProgressBar } from "@heroui/react";
import { ManualDownloadLinks } from "./UpdateEntry";

function formatVersion(version: string) {
  const value = version.trim();
  if (!value) return "";
  return value.startsWith("V") || value.startsWith("v") ? value : `V${value}`;
}

export function ForceUpdateDialog() {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [installError, setInstallError] = useState("");
  const [state, setState] = useState<UpdateState>({
    percent: 0,
    received: 0,
    status: "idle",
    total: 0,
  });
  const startedRef = useRef(false);

  function startDownload() {
    setInstallError("");
    startedRef.current = true;
    void window.desktop.startUpdateDownload().catch(() => undefined);
  }

  useEffect(() => {
    const offState = window.desktop.onUpdateState((next) => {
      setState(next);
    });

    void window.desktop
      .checkForUpdates()
      .then((result) => {
        setInfo(result);
        if (!result.forceUpdate) return;
        if (result.alreadyDownloaded) {
          setState((prev) => ({
            ...prev,
            percent: 100,
            status: "ready",
          }));
          return;
        }
        if (!startedRef.current) startDownload();
      })
      .catch(() => undefined);

    return offState;
  }, []);

  if (!info?.forceUpdate) return null;

  const latestLabel = formatVersion(info.latestVersion);
  const currentLabel = formatVersion(info.currentVersion);
  const ready = state.status === "ready";
  const downloading = state.status === "downloading";
  const errorMessage =
    state.status === "error"
      ? state.message || "下载失败，请使用下方链接手动下载"
      : "";

  function handleAction() {
    if (ready) {
      setInstallError("");
      void window.desktop.installUpdate().catch((error) => {
        setInstallError(
          error instanceof Error ? error.message : "安装失败，请手动下载",
        );
      });
      return;
    }
    startDownload();
  }

  return (
    <Modal.Backdrop
      isDismissable={false}
      isKeyboardDismissDisabled
      isOpen
      onOpenChange={() => undefined}
    >
      <Modal.Container size="sm">
        <Modal.Dialog>
          <Modal.Header>
            <Modal.Heading>需要更新版本</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="flex flex-col gap-4">
            <p className="text-sm text-black">
              当前版本 {currentLabel || info.currentVersion}{" "}
              已不再受支持，请更新至最新版本 {latestLabel} 后继续使用。
            </p>
            {downloading ? (
              <div className="flex flex-col gap-2">
                <ProgressBar
                  aria-label="下载进度"
                  className="w-full gap-0"
                  color="success"
                  isIndeterminate={state.total <= 0 && state.received > 0}
                  value={Math.round(state.percent)}
                >
                  <ProgressBar.Track className="h-1.5 rounded-full bg-black/15">
                    <ProgressBar.Fill className="rounded-full bg-brand" />
                  </ProgressBar.Track>
                </ProgressBar>
                <span className="text-xs text-muted">
                  正在下载更新 {Math.round(state.percent)}%
                </span>
              </div>
            ) : null}
            {errorMessage || installError ? (
              <p className="text-sm text-red-600">
                {installError || errorMessage}
              </p>
            ) : null}
            <ManualDownloadLinks
              githubUrl={info.githubUrl}
              qiniuUrl={info.qiniuUrl}
            />
          </Modal.Body>
          <Modal.Footer>
            <Button
              className="bg-brand text-white hover:bg-brand-hover"
              isDisabled={downloading}
              onPress={handleAction}
            >
              {ready
                ? "安装更新"
                : downloading
                  ? `下载中 ${Math.round(state.percent)}%`
                  : state.status === "error"
                    ? "重试下载"
                    : "立即更新"}
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
