import videojs from "video.js";
import type VjsPlayer from "video.js/dist/types/player";
import type MenuButtonType from "video.js/dist/types/menu/menu-button";
import type MenuItemType from "video.js/dist/types/menu/menu-item";

/**
 * Cắt khung và thu phóng kiểu VLC, làm hoàn toàn bằng CSS trên thẻ <video>:
 * - Cắt khung: giữ phần giữa của hình theo tỉ lệ đã chọn (clip-path), rồi phóng
 *   phần đó cho vừa khung phát.
 * - Thu phóng: phóng to thêm quanh tâm, phần tràn ra ngoài khung bị che.
 * Luồng video không bị xử lý lại nên không tốn thêm CPU/GPU đáng kể.
 */

export interface CropOption {
  label: string;
  /** null = giữ nguyên hình gốc, "fill" = theo tỉ lệ khung phát (lấp kín, không viền đen). */
  ratio: number | "fill" | null;
}

export const CROP_OPTIONS: CropOption[] = [
  { label: "Mặc định", ratio: null },
  { label: "Lấp đầy khung", ratio: "fill" },
  { label: "16:9", ratio: 16 / 9 },
  { label: "16:10", ratio: 16 / 10 },
  { label: "4:3", ratio: 4 / 3 },
  { label: "5:4", ratio: 5 / 4 },
  { label: "1:1", ratio: 1 },
  { label: "1.85:1", ratio: 1.85 },
  { label: "2.21:1", ratio: 2.21 },
  { label: "2.35:1", ratio: 2.35 },
  { label: "2.39:1", ratio: 2.39 },
];

export const ZOOM_OPTIONS = [1, 1.25, 1.5, 1.75, 2];

export function zoomLabel(zoom: number): string {
  return zoom === 1 ? "Mặc định" : `${zoom}×`;
}

interface FrameState {
  crop: number;
  zoom: number;
}

// Nhớ lựa chọn theo từng phim trong lúc app đang mở: chuyển tập vẫn giữ khung đã
// cắt, nhưng mở phim khác thì về mặc định (giống VLC không áp khung cũ cho file mới).
const remembered = new Map<string, FrameState>();

export class FrameController {
  private crop: number;
  private zoom: number;
  private readonly listeners = new Set<() => void>();
  private readonly observer: ResizeObserver;
  private video: HTMLVideoElement | null = null;

  constructor(
    private readonly player: VjsPlayer,
    private readonly key: string,
  ) {
    const saved = remembered.get(key);
    this.crop = saved?.crop ?? 0;
    this.zoom = saved?.zoom ?? 0;

    this.observer = new ResizeObserver(() => this.apply());
    this.observer.observe(player.el());

    // Độ phân giải có thể đổi giữa chừng khi HLS chuyển chất lượng.
    player.on(["loadedmetadata", "resize", "playerresize", "fullscreenchange"], () => this.apply());
    player.on("dispose", () => this.observer.disconnect());
  }

  get cropIndex() {
    return this.crop;
  }

  get zoomIndex() {
    return this.zoom;
  }

  get cropOption() {
    return CROP_OPTIONS[this.crop];
  }

  get zoomValue() {
    return ZOOM_OPTIONS[this.zoom];
  }

  setCrop(index: number) {
    this.crop = wrap(index, CROP_OPTIONS.length);
    this.changed();
  }

  setZoom(index: number) {
    this.zoom = wrap(index, ZOOM_OPTIONS.length);
    this.changed();
  }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed() {
    remembered.set(this.key, { crop: this.crop, zoom: this.zoom });
    this.apply();
    this.listeners.forEach((listener) => listener());
  }

  apply() {
    const video = this.findVideo();
    if (!video) return;

    const style = video.style;
    const width = video.clientWidth;
    const height = video.clientHeight;
    const sourceWidth = video.videoWidth;
    const sourceHeight = video.videoHeight;
    const ratio = this.cropOption.ratio;
    const zoom = this.zoomValue;

    if (!width || !height || !sourceWidth || !sourceHeight || (ratio === null && zoom === 1)) {
      style.clipPath = "";
      style.transform = "";
      return;
    }

    // Kích thước hình gốc khi được thu vừa khung (object-fit: contain mặc định).
    const fitScale = Math.min(width / sourceWidth, height / sourceHeight);

    // Vùng giữ lại sau khi cắt, tính theo pixel của nguồn.
    const target = ratio === "fill" ? width / height : (ratio ?? sourceWidth / sourceHeight);
    let cropWidth = sourceWidth;
    let cropHeight = sourceHeight;
    if (target > sourceWidth / sourceHeight) cropHeight = sourceWidth / target;
    else cropWidth = sourceHeight * target;

    // Phóng vùng đã cắt cho vừa khung, rồi nhân thêm mức thu phóng.
    const cropScale = Math.min(width / cropWidth, height / cropHeight) / fitScale;
    const insetX = (width - cropWidth * fitScale) / 2;
    const insetY = (height - cropHeight * fitScale) / 2;

    style.clipPath = ratio === null ? "" : `inset(${insetY}px ${insetX}px)`;
    style.transform = `scale(${cropScale * zoom})`;
  }

  private findVideo(): HTMLVideoElement | null {
    if (this.video?.isConnected) return this.video;
    this.video = this.player.el()?.querySelector<HTMLVideoElement>("video.vjs-tech") ?? null;
    return this.video;
  }
}

function wrap(index: number, length: number) {
  return ((index % length) + length) % length;
}

// --- Nút trên thanh điều khiển -------------------------------------------------

const MenuButton = videojs.getComponent("MenuButton") as unknown as typeof MenuButtonType;
const MenuItem = videojs.getComponent("MenuItem") as unknown as typeof MenuItemType;

type FrameKind = "crop" | "zoom";

interface FrameMenuOptions {
  // Instance của class (không phải object thường) nên video.js giữ nguyên tham
  // chiếu khi merge options, không sao chép.
  frame: FrameController;
  kind: FrameKind;
  title: string;
}

class FrameMenuItem extends MenuItem {
  handleClick() {
    const { frame, kind, index } = this.options_ as FrameMenuOptions & { index: number };
    if (kind === "crop") frame.setCrop(index);
    else frame.setZoom(index);
  }
}

class FrameMenuButton extends MenuButton {
  constructor(player: VjsPlayer, options: FrameMenuOptions) {
    super(player, options);
    this.controlText(options.title);

    const sync = () => {
      this.update();
      this.refreshState();
    };
    const unsubscribe = options.frame.onChange(sync);
    this.on("dispose", unsubscribe);
    this.refreshState();
  }

  private get frameOptions() {
    return this.options_ as FrameMenuOptions;
  }

  buildWrapperCSSClass() {
    return `vjs-frame-button vjs-frame-${this.frameOptions.kind} ${super.buildWrapperCSSClass()}`;
  }

  createItems() {
    const { frame, kind } = this.frameOptions;
    const labels =
      kind === "crop" ? CROP_OPTIONS.map((option) => option.label) : ZOOM_OPTIONS.map(zoomLabel);
    const selected = kind === "crop" ? frame.cropIndex : frame.zoomIndex;

    return labels.map(
      (label, index) =>
        new FrameMenuItem(this.player(), {
          label,
          selectable: true,
          selected: index === selected,
          frame,
          kind,
          index,
        }),
    );
  }

  // Nút sáng màu thương hiệu khi đang khác mặc định, để biết hình đang bị cắt/phóng.
  private refreshState() {
    const { frame, kind } = this.frameOptions;
    const active = kind === "crop" ? frame.cropIndex !== 0 : frame.zoomIndex !== 0;
    this.toggleClass("is-active", active);
  }
}

/** Gắn hai nút cắt khung / thu phóng vào thanh điều khiển, ngay trước nút PiP. */
export function installFrameControls(player: VjsPlayer, key: string): FrameController {
  const frame = new FrameController(player, key);
  const controlBar = player.getChild("ControlBar");
  if (!controlBar) return frame;

  const pip = controlBar.getChild("PictureInPictureToggle");
  const children = controlBar.children();
  const index = pip ? children.indexOf(pip) : children.length;

  controlBar.addChild(
    new FrameMenuButton(player, { frame, kind: "crop", title: "Cắt khung (C)" }),
    {},
    index,
  );
  controlBar.addChild(
    new FrameMenuButton(player, { frame, kind: "zoom", title: "Thu phóng (Z)" }),
    {},
    index + 1,
  );
  return frame;
}
