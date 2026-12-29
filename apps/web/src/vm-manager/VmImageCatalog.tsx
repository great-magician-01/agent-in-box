import type { ImageRecord } from "@agent-in-box/protocol";
import { ImageCatalog as ImageCatalogPanel } from "../ImageCatalog";
import type { UseVmManagerListResult } from "./useVmManagerList";

export function VmImageCatalog({
  withHeading,
  list,
  onOpenCreate,
}: {
  withHeading: boolean;
  list: UseVmManagerListResult;
  onOpenCreate(image?: ImageRecord): void;
}): React.JSX.Element {
  return (
    <ImageCatalogPanel
      withHeading={withHeading}
      images={list.images}
      loading={list.imagesLoading}
      loadError={list.imagesError}
      catalogMissing={list.catalog === null}
      downloadTotals={list.downloadTotals}
      downloadBusy={list.downloadBusy}
      cancelBusy={list.cancelBusy}
      streamState={list.streamState}
      activeDownloads={list.activeDownloads}
      refreshingManifest={list.refreshingManifest}
      supervisorAvailable={list.supervisorAvailable}
      onRefreshManifest={() => void list.refreshManifest()}
      onRefreshAll={() => void list.retryImages()}
      onDownload={(image) => void list.downloadImage(image)}
      onCancel={(image) => void list.cancelDownload(image)}
      onCreate={onOpenCreate}
    />
  );
}
