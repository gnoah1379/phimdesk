# Hướng dẫn phát hành phiên bản mới

Tài liệu này mô tả cách đưa một phiên bản PhimDesk lên GitHub Releases: chuẩn bị, tạo tag, theo
dõi workflow, kiểm tra kết quả và xử lý các lỗi hay gặp.

Tóm tắt nhanh cho người đã quen:

```bash
git switch main && git pull
npm run build                # kiểm tra build qua trước khi gắn tag
npm version patch            # bump version + commit + tag vX.Y.Z
git push --follow-tags       # đẩy commit và tag → kích hoạt workflow Release
gh run watch                 # chọn run "Release" để theo dõi
```

---

## 1. Cơ chế hoạt động

| Thành phần | Vai trò |
| --- | --- |
| `.github/workflows/ci.yml` | Mỗi lần push/PR vào `main`: `npm ci` + `npm run build` trên Ubuntu. Chỉ kiểm tra build, không đóng gói |
| `.github/workflows/release.yml` | Khi push tag `vX.Y.Z`: đóng gói trên 3 hệ điều hành rồi tạo GitHub Release |
| `electron/updater.ts` | App gọi `releases/latest` của GitHub, nếu tag mới hơn phiên bản đang chạy thì báo người dùng |

Workflow Release gồm hai job:

1. **`build`**: chạy song song trên `macos-latest`, `windows-latest`, `ubuntu-latest`. Mỗi máy
   kiểm tra tag có khớp `"version"` trong `package.json`, chạy `npm ci`, `npm run build`,
   `electron-builder`, rồi tải file cài đặt lên dưới dạng artifact.
2. **`publish`**: gom artifact, tạo `SHA256SUMS.txt` và tạo GitHub Release tên `PhimDesk vX.Y.Z`
   với release notes tự sinh từ danh sách commit.
   - Job này **vẫn chạy khi một nền tảng build lỗi**, và phát hành những bản đã có.
   - Nếu release của tag đã tồn tại, nó chỉ tải thêm hoặc ghi đè file (`--clobber`) thay vì tạo
     mới, nên có thể bổ sung bản còn thiếu bằng cách chạy lại job lỗi (xem mục 5.1).

File sinh ra trong mỗi bản phát hành:

| Nền tảng | File |
| --- | --- |
| macOS (Apple Silicon) | `PhimDesk-X.Y.Z-arm64.dmg` |
| Windows | `PhimDesk.Setup.X.Y.Z.exe` |
| Linux | `PhimDesk-X.Y.Z.AppImage`, `phimdesk_X.Y.Z_amd64.deb` |
| Tất cả | `SHA256SUMS.txt` |

---

## 2. Chuẩn bị

- [ ] Đang ở nhánh `main` và đã đồng bộ với remote (`git pull`).
- [ ] Mọi thay đổi muốn phát hành đã được commit. `npm version` sẽ từ chối chạy nếu working tree
      còn file sửa dở.
- [ ] `npm run build` chạy qua trên máy. Lệnh này kiểm tra kiểu (cả renderer và main) và build
      đầy đủ, giống bước CI chạy.
- [ ] Nếu sửa phần phát phim, phần cập nhật hoặc phần cửa sổ, hãy chạy thử `npm run dev`. Muốn thử
      bản đóng gói thì dùng `npm run dist` (chỉ đóng gói cho hệ điều hành đang dùng).
- [ ] Không commit `bun.lock` hay lockfile của trình quản lý gói khác. Dự án dùng npm, CI chạy
      `npm ci` theo `package-lock.json`.

---

## 3. Chọn số phiên bản

Phiên bản theo dạng `MAJOR.MINOR.PATCH`:

| Lệnh | Khi nào | Ví dụ |
| --- | --- | --- |
| `npm version patch` | Sửa lỗi, thay đổi nhỏ | 0.1.4 → 0.1.5 |
| `npm version minor` | Thêm tính năng | 0.1.4 → 0.2.0 |
| `npm version major` | Thay đổi lớn, không tương thích | 0.1.4 → 1.0.0 |

`npm version` làm ba việc cùng lúc: sửa `"version"` trong `package.json` và `package-lock.json`,
tạo commit có message là số phiên bản (ví dụ `0.1.5`), và tạo tag `v0.1.5`.

**Không tự sửa tay** `"version"` rồi gắn tag riêng. Nếu tag và `package.json` lệch nhau, workflow
sẽ dừng ngay ở bước kiểm tra (xem mục 5.3).

**Mỗi số phiên bản chỉ phát hành một lần.** Bản đã phát hành mà có lỗi thì sửa rồi lên số mới,
không tái sử dụng tag cũ: người dùng có thể đã tải bản cũ, và updater so sánh theo số phiên bản.

---

## 4. Phát hành

```bash
npm version patch
git push --follow-tags
```

`--follow-tags` đẩy cả commit lẫn tag lên. Tag kích hoạt workflow Release, còn commit trên `main`
kích hoạt CI.

### 4.1. Theo dõi workflow

Một lần chạy mất khoảng **12–15 phút**, phần lâu nhất là job macOS.

```bash
gh run list --limit 3              # xem run "Release" của tag vừa đẩy
gh run watch <run-id>              # theo dõi tới khi xong
```

Hoặc mở tab **Actions** trên GitHub.

### 4.2. Kiểm tra kết quả

```bash
gh release view vX.Y.Z             # danh sách file đính kèm
```

- [ ] Có đủ 5 file như bảng ở mục 1. Thiếu file nào thì xem mục 5.1.
- [ ] Tải bản cài của nền tảng vừa sửa về và mở thử. Cách mở app chưa ký số trên macOS và Windows
      có trong README, mục 6.2 và 6.3.
- [ ] Release notes tự sinh liệt kê đúng các commit. Muốn viết lại thì dùng
      `gh release edit vX.Y.Z --notes-file notes.md` hoặc sửa trên giao diện GitHub.

### 4.3. Người dùng nhận bản mới thế nào

App đang cài sẽ hỏi `https://api.github.com/repos/gnoah1379/phimdesk/releases/latest` khoảng 4 giây
sau khi mở, và báo nếu có bản mới. Không có cập nhật tự động: người dùng tự tải file cài đặt.

Updater **bỏ qua release nháp (draft) và pre-release**. Có thể dùng điều này để phát hành thử:

```bash
gh release edit vX.Y.Z --prerelease                    # ẩn khỏi updater, vẫn tải được bằng link
gh release edit vX.Y.Z --prerelease=false --latest     # công bố chính thức
```

---

## 5. Xử lý sự cố

### 5.1. Job macOS bị hủy, release thiếu file `.dmg`

**Dấu hiệu:** job `build (macos-latest, ...)` có trạng thái *cancelled* sau khoảng 15 phút và không
chạy bước nào. Phần annotation ghi:

```
The job was not acquired by Runner of type hosted even after multiple attempts
Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.
```

**Nguyên nhân:** GitHub hết runner macOS arm64 nên không cấp được máy. Code và workflow không có
lỗi gì.

**Hệ quả:** release vẫn được tạo với bản Windows và Linux, nhưng thiếu `.dmg`. Người dùng macOS
vẫn được updater báo có bản mới, dù chưa có file để tải.

**Cách xử lý:**

1. Nếu muốn tránh báo nhầm cho người dùng macOS, tạm chuyển release sang pre-release:
   `gh release edit vX.Y.Z --prerelease`.
2. Chạy lại job lỗi: trên GitHub mở run → **Re-run jobs → Re-run failed jobs**, hoặc dùng lệnh
   `gh run rerun <run-id> --failed`. Job `publish` chạy lại theo và tải thêm `.dmg` vào release
   đã có. Nếu vẫn không có máy thì đợi vài giờ rồi thử lại.
3. Nếu đã chuyển ở bước 1, công bố lại: `gh release edit vX.Y.Z --prerelease=false --latest`.

### 5.2. Build lỗi thật trên một nền tảng

Mở log của job lỗi, `gh run view <run-id> --log-failed` là đủ. Sửa code trên `main`, sau đó phát
hành số phiên bản mới (`npm version patch`). Không sửa đè lên tag cũ.

Nếu tag lỗi chưa tạo ra release nào, có thể xoá cho gọn (mục 5.4).

### 5.3. Lỗi "Tag vX.Y.Z không khớp phiên bản package.json"

Tag được tạo bằng tay hoặc `"version"` bị sửa tay. Xoá tag (mục 5.4), rồi dùng `npm version` để
tạo lại cho đúng.

### 5.4. Xoá tag hoặc release tạo nhầm

```bash
gh release delete vX.Y.Z             # xoá release (giữ tag), nếu đã có
git tag -d vX.Y.Z                    # xoá tag ở máy
git push origin :refs/tags/vX.Y.Z    # xoá tag trên GitHub
```

Chỉ xoá release khi chắc chắn chưa ai tải. Nếu cần tạo lại cùng số phiên bản (chỉ khi tag chưa
từng có release), checkout đúng commit rồi:

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
```

### 5.5. Cảnh báo "Node.js 20 is deprecated" trong log Actions

Đây là cảnh báo về phiên bản của các action (`actions/checkout@v4`, `setup-node@v4`,
`upload-artifact@v4`, `download-artifact@v4`), không phải về Node dùng để build app. Hiện tại
không làm hỏng release. Khi có thời gian, hãy nâng các action này lên phiên bản mới.

### 5.6. Không dùng `electron-builder --publish`

Trên CI có tag, electron-builder sẽ tự cố publish lên GitHub và đòi `GH_TOKEN`. Việc publish đã do
job `publish` đảm nhiệm, nên `package.json` đặt `"publish": null` để tắt hành vi này. Đừng bật lại.
