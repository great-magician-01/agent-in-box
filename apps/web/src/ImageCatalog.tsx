import type { ImageRecord } from "@agent-in-box/protocol";
import { Download, Image as ImageIcon, Plus, RefreshCw, X } from "lucide-react";
import type { ImageEventStreamState } from "./api";
import { IMAGE_STATUS_LABELS, formatBytes, formatProgressPercent } from "./format";
import { EmptyState, ErrorState, LoadingState } from "./ui";
import { imageStatusPillClass } from "./vm-manager.policy";

interface ImageCatalogProps {
  withHeading: boolean;
  images: readonly ImageRecord[];
  loading: boolean;
  loadError: string | null;
  catalogMissing: boolean;
  downloadTotals: Record<string, number>;
  downloadBusy: Record<string, boolean>;
  cancelBusy: Record<string, boolean>;
  streamState: ImageEventStreamState;
  activeDownloads: boolean;
  refreshingManifest: boolean;
  supervisorAvailable: boolean;
  onRefreshManifest(): void;
  onRefreshAll(): void;
  onDownload(image: ImageRecord): void;
  onCancel(image: ImageRecord): void;
  onCreate(image: ImageRecord): void;
}

export function ImageCatalog(props: ImageCatalogProps): React.JSX.Element {
  const {
    withHeading,
    images,
    loading,
    loadError,
    catalogMissing,
    downloadTotals,
    downloadBusy,
    cancelBusy,
    streamState,
    activeDownloads,
    refreshingManifest,
    supervisorAvailable,
    onRefreshManifest,
    onRefreshAll,
    onDownload,
    onCancel,
    onCreate,
  } = props;
  return (
    <div className="vm-images">
      <div className="vm-section-head">
        <div>
          {withHeading && <h3 className="vm-section-title">镜像库</h3>}
          <p className="muted small">
            仅已下载并校验完成的 Linux 或 Windows 镜像可用于创建虚拟机。
          </p>
        </div>
        <button
          type="button"
          className="secondary sm"
          onClick={() => void onRefreshManifest()}
          disabled={refreshingManifest}
          aria-busy={refreshingManifest}
        >
          <RefreshCw aria-hidden="true" />
          {refreshingManifest ? "刷新中…" : "刷新清单"}
        </button>
      </div>
      {streamState === "reconnecting" && activeDownloads && (
        <p className="muted small" role="status">
          下载进度实时通道重连中；仍会每 2 秒轮询。
        </p>
      )}
      {loadError && catalogMissing ? (
        <ErrorState
          title="暂时无法读取镜像目录"
          message="请确认本地服务正在运行，然后重试。"
          onRetry={() => void onRefreshAll()}
        />
      ) : loading && images.length === 0 ? (
        <LoadingState label="正在读取镜像目录…" />
      ) : images.length === 0 ? (
        <EmptyState
          title="还没有镜像记录"
          description="刷新镜像清单以获取 Linux 基线镜像，或通过自定义清单加入合法的自建 Windows 黄金镜像。"
          icon={<ImageIcon />}
          action={
            <button
              type="button"
              className="secondary"
              onClick={() => void onRefreshManifest()}
              disabled={refreshingManifest}
            >
              刷新镜像清单
            </button>
          }
        />
      ) : (
        <div className="vm-img-grid">
          {images.map((image) => {
            const isDownloading = image.status === "downloading" || image.status === "verifying";
            const canDownload =
              image.status === "not_downloaded" ||
              image.status === "cancelled" ||
              image.status === "failed";
            const totalBytes = Math.max(downloadTotals[image.id] ?? 0, image.sizeBytes);
            const percent =
              image.status === "available"
                ? 100
                : formatProgressPercent(image.downloadedBytes, totalBytes);
            const isDownloadBusy = downloadBusy[image.id] ?? false;
            const isCancelBusy = cancelBusy[image.id] ?? false;
            const showCancel = isDownloading || isDownloadBusy;
            const downloadLabel = isDownloadBusy
              ? "下载中…"
              : image.downloadedBytes > 0
                ? "继续下载"
                : image.status === "failed"
                  ? "重试下载"
                  : "下载";
            return (
              <article className="vm-img" key={image.id} aria-label={`镜像 ${image.name}`}>
                <div className="vm-img-head">
                  <div>
                    <h3>{image.name}</h3>
                    <p className="muted small">
                      {image.provisioningProfile === "linux-server-worker"
                        ? "服务器版（无桌面）"
                        : image.provisioningProfile === "linux-desktop-worker"
                          ? "桌面版"
                          : image.osFamily === "windows"
                            ? "Windows 桌面"
                            : "通用"}
                      {" · "}
                      {image.osFamily === "linux" ? "Linux" : "Windows"} {image.osVersion} ·{" "}
                      {image.architecture} · 版本 {image.version}
                    </p>
                  </div>
                  <span className={`pill ${imageStatusPillClass(image.status)}`}>
                    {IMAGE_STATUS_LABELS[image.status]}
                  </span>
                </div>
                <div className="vm-img-meta">
                  <span>大小 {formatBytes(image.sizeBytes)}</span>
                  <span>
                    已下载 {formatBytes(image.downloadedBytes)}
                    {percent !== null ? ` · ${percent}%` : ""}
                  </span>
                </div>
                <div
                  className="bar-track vm-progress"
                  role="progressbar"
                  aria-label={`${image.name} 下载进度`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent ?? undefined}
                >
                  <span
                    className={
                      percent === null && isDownloading ? "bar-fill indeterminate" : "bar-fill"
                    }
                    style={percent !== null ? { width: `${percent}%` } : undefined}
                  />
                </div>
                {image.status === "available" && image.localPath && (
                  <code className="inline truncate" title={image.localPath}>
                    {image.localPath}
                  </code>
                )}
                {image.errorMessage && (
                  <p
                    className={
                      image.status === "cancelled" ? "warning-line small" : "error-line small"
                    }
                  >
                    {image.errorMessage}
                  </p>
                )}
                <div className="vm-img-actions">
                  {showCancel ? (
                    <button
                      type="button"
                      className="secondary sm"
                      onClick={() => void onCancel(image)}
                      disabled={isCancelBusy}
                      aria-busy={isCancelBusy}
                    >
                      <X aria-hidden="true" />
                      {isCancelBusy ? "取消中…" : "取消下载"}
                    </button>
                  ) : canDownload ? (
                    <button
                      type="button"
                      className="secondary sm"
                      onClick={() => void onDownload(image)}
                      disabled={isDownloadBusy || isCancelBusy}
                      aria-busy={isDownloadBusy}
                    >
                      <Download aria-hidden="true" />
                      {downloadLabel}
                    </button>
                  ) : null}
                  {image.status === "available" && (
                    <button
                      type="button"
                      className="secondary sm"
                      onClick={() => onCreate(image)}
                      disabled={!supervisorAvailable}
                    >
                      <Plus aria-hidden="true" />
                      用此镜像创建
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
