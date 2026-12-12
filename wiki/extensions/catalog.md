# Extensions and theme catalog

Phạm vi: resources public trong `packages/pi-learn-extensions/`, ownership và luồng tích hợp TUI. Đây là canonical contract ChatGPT usage ↔ Aurora; chi tiết Wiki ở [Wiki capability](wiki-extension.md). Không có server hoặc dịch vụ account của Pi Learn.

## Wiki

Entrypoint `packages/pi-learn-extensions/extensions/wiki/index.ts` đăng ký `/wiki` và `/wiki-update`. Agent hiện tại thực hiện tác vụ; command layer quản lý snapshot/validation/metadata. Xem [lifecycle](wiki-extension.md#commands-and-run-lifecycle), [agent-directed rule updates](wiki-extension.md#agent-directed-rule-updates) và [tests](../operations/testing-and-safety.md#automated-tests).

## Herdsman configuration companion

Subagents dùng external `pi-herdsman` cài riêng trong Herdr TUI; runtime ThinkRail Agent/result tools và `/subagents` cũ đã bị xóa. Pi Learn giữ profile và explicit setup script, không orchestration engine hoặc auto-installed dependency. Xem [portable setup](../operations/herdsman-setup.md). Wiki Spec Graph core vẫn độc lập và được giữ nguyên; các child permissions/lifecycle do Herdsman quản lý, không tự nhận guard/model bridge của runtime cũ.

## ChatGPT usage status

Ownership toàn bộ ở `packages/pi-learn-extensions/extensions/chatgpt-usage-status/index.ts`: OAuth compatibility, account persistence, network usage, cache và producer của state Aurora đọc.

### Commands và provider gating

| Command | Tác dụng |
|---|---|
| `/chatgpt-login` | Chọn OpenAI/Codex hoặc truyền `openai` hay `openai-codex`; lưu và kích hoạt account |
| `/chatgpt-usage` | Hiện details; OpenAI hỏi xác nhận cặp nếu thiếu ID; tham số `unlink` bỏ liên kết thủ công |
| `/chatgpt-usage-refresh` | Force fetch quota, không dùng ready cache |
| `/chatgpt-accounts` | Import OAuth hiện tại và liệt kê theo provider |
| `/chatgpt-switch` | Chuyển vòng sang account tiếp theo; không có picker |
| `/chatgpt-delete` | Picker + xác nhận xóa một hoặc tất cả |
| `/chatgpt-logout` | Alias của delete, không mặc định xóa ngay |

Các command cần `ctx.hasUI`, không tự đổi model. Switch/delete/alias tác động nhóm OpenAI khi model thuộc `openai`; còn lại dùng nhóm Codex như trước. API key không phải subscription; chuyển từ API key sang OAuth qua `/login openai` của Pi.

### Luồng usage và cache

`session_start`, `model_select` và `agent_end` cập nhật theo provider. Đổi nhóm huỷ usage pending và bỏ cache/badge cũ. Provider khác không hiện usage.

- `openai`: chỉ hiển thị quota của OAuth `openai-codex` đang hoạt động trong Pi. Nếu có ChatGPT account ID thì phải khớp, không so email hay organization ID. Nếu thiếu, chỉ hỏi khi chạy lệnh xem usage. Xác nhận lưu `linkedCodexId` trên bản ghi OAuth OpenAI của extension. Cache và request gắn với cặp đăng ký OpenAI + account Codex. Đổi cặp, huỷ liên kết hoặc dùng API key thì bỏ số liệu cũ. Không tự đổi model, không dùng OpenCode fallback, không gửi token OpenAI trực tiếp sang Codex. Khi Codex hết hạn, đợi event/command có runtime Pi để refresh. [ChatGPT Usage](https://chatgpt.com/settings/usage) hiển thị cả giới hạn riêng của app.
- Cả hai nhóm refresh khi chọn model, hết lượt và theo interval 60 giây nếu đang hiển thị. Riêng khi dùng trực tiếp `openai-codex` hoặc alias `chatgpt`, giữ thứ tự fallback dưới đây.

`loadChatGptOauth()` tìm lần lượt OAuth openai-codex trong Pi store, chatgpt trong Pi store, rồi openai trong OpenCode store. Token sắp hết hạn trong 30 giây được refresh bằng POST `https://auth.openai.com/oauth/token`, persist về store nguồn; usage GET `https://chatgpt.com/backend-api/wham/usage` gửi Bearer và `ChatGPT-Account-Id` nếu có.

`normalizeUsage()` nhận `rate_limit.primary_window`/`secondary_window`, map sang `fiveHour`/`weekly`; tên hiển thị dựa `limit_window_seconds`, không giả định API luôn trả 5 giờ/7 ngày. Phải có ít nhất một window có used_percent dạng number. Phần trăm round/clamp 0–100; remaining = 100 − used; reset_at là epoch giây, fetchedAt là epoch mili giây.

State riêng cho mỗi extension instance: idle, disabled (không OAuth), ready(snapshot), error(message, optional snapshot). Một promise `pending` gộp fetch đồng thời kể cả force; chỉ ready cache trẻ hơn 60 giây được reuse. Lỗi ngay sau ready giữ snapshot và đánh stale; lỗi liên tiếp khi cache đã error không tiếp tục giữ snapshot cũ. Reset cache sau login/switch/delete hoặc shutdown sẽ hủy usage GET đang chạy và bỏ kết quả muộn, kể cả adapter không tuân abort; fetch chưa có timeout/retry riêng.

Details widget dưới editor tự ẩn sau 12 giây. Normal usage không tạo status/footer line trùng: cập nhật global state cho Aurora, xóa status/widget. Nếu không dùng Aurora, xem details bằng command.

### Account state và persistence

Credential record: type oauth, access, refresh, expires (mili giây), optional accountId/username. Saved account thêm accountId bắt buộc, label, addedAt, lastUsedAt; store gồm accounts và activeAccountId, upsert theo accountId. JWT claims được decode để lấy ID/tên, không phải bước xác minh chữ ký.

Các path dưới đây chỉ mô tả **source contract**, không yêu cầu mở dữ liệu thật:

- Pi store: `~/.pi/agent/auth.json`.
- Saved accounts: `chatgpt-usage-accounts.json` (Codex cũ) và `chatgpt-openai-accounts.json` (OpenAI), trong `PI_CODING_AGENT_DIR` hoặc `~/.pi/agent`.
- Fallback OpenCode: `$XDG_DATA_HOME/opencode/auth.json`, mặc định `~/.local/share/opencode/auth.json`.

Login dùng legacy `modelRegistry.authStorage` hoặc `modelRegistry.runtime.login`. Với OpenAI, truyền `getDeviceId` từ SettingsManager của Pi, giữ `clientId` và `scopes` khi switch, refresh bằng OAuth adapter của provider. ID lưu nội bộ là SHA-256 của client ID do OpenAI cấp cho đăng ký; không có tên thì hiện nhãn ngắn. Đăng ký mới có thể thành mục mới dù cùng người dùng. Codex vẫn dùng accountId và refresh riêng.

Trước login/switch, lưu OAuth hiện tại. Switch kích hoạt account kế tiếp trong nhóm; runtime refresh với allowNetwork false. Delete active chọn account còn lại đầu tiên; hết account hoặc xoá tất cả chỉ xoá OAuth của nhóm đã chọn (Codex bao gồm alias chatgpt). Không xoá OpenCode fallback; usage có thể xuất hiện lại nếu fallback còn credential.

Ghi file extension dùng lock `.lock` exclusive `wx`, tối đa 100 lần thử cách 50 ms, loại lock cũ hơn 30 giây, dọn lock trong finally. Tạo directory mode 0700, file 0600 và best-effort chmod; không mã hóa credential và không có cross-file transaction. `readJson()` nuốt read/parse error thành `{}`: không được suy ra store thật sự trống, và write sau đó có thể mất dữ liệu không parse được.

### Contract dùng chung với Aurora

Producer `setGlobalUsage()` cho cả hai nhóm ghi `globalThis.__piChatGptUsageStatus`:

| Field | Contract |
|---|---|
| username | Optional; chỉ tên hiển thị, không token |
| fiveHour, weekly | Optional window: label, used, remaining, resetAt |
| stale | true khi đang hiện snapshot sau fetch error |
| updatedAt | snapshot fetchedAt, mili giây |

Consumer trong repository là `getChatGptUsageBadge()` ở Aurora. Consumer không dùng `updatedAt` để tự hết hạn dữ liệu; stale do producer quyết định. Không có evidence về consumer ngoài repo. Contract là object in-process, không schema version/export package/event bus; khi đổi field phải kiểm tra cả producer lẫn consumer.

Shutdown kết thúc lifetime của instance, hủy OAuth/dialog signal và usage GET, dừng interval cùng timeout details/list accounts, xóa status/widget/global/cache/pending và active flag. Các continuation account/usage kiểm lifetime ngay trong caller sau `await`, trước khi dùng lại ctx hoặc bắt đầu side effect; kiểm trong promise helper không đủ vì shutdown có thể chen giữa hai microtask. Usage còn kiểm generation tại lúc publish; callback OAuth muộn không dùng ctx/pi cũ. Instance mới có state riêng, không kích hoạt lại command đã nghỉ. Flow account không gọi `newSession`/`reload`; không cần tạo session mới để đổi/xóa account. Thao tác credential/file đã bắt đầu vẫn có thể hoàn tất sau shutdown; đây không phải rollback hay cross-file transaction, và token refresh đang chạy vẫn giữ luồng persist credential.

### Lỗi và thay đổi an toàn

Không OAuth: hướng dẫn login. HTTP usage/token lỗi, response thiếu window/token hoặc lock timeout: báo lỗi; details có thể hiện cached snapshot theo quy tắc trên. Không có bảo đảm remote endpoint ổn định hoặc tương thích mọi host version. Không log token/body OAuth; không chia sẻ nguyên notification chưa rà soát.

Khi sửa auth adapter, kiểm tra legacy/runtime path và account switch thật trong môi trường riêng được người dùng cho phép. `tests/chatgpt-usage/lifecycle.test.mjs` kiểm shutdown races, delete/alias/switch/login, pending usage và legacy/runtime adapters bằng dữ liệu giả; có thêm check invalidation với installed Pi runner. Không thay OAuth/network hoặc TUI reload thật; checklist ở [manual verification](../operations/testing-and-safety.md#chatgpt-usage-and-aurora).

## Aurora UI

Ownership `packages/pi-learn-extensions/extensions/aurora-ui.ts`: editor/footer, banner, badge context/model/thinking/session/cwd/Git, working message, theme picker, **sidebar và `/tree-v2`**. Helpers ở `extensions/aurora/`, không có index/manifest và không auto-load riêng; Aurora đăng ký một lần. Theme resource riêng, không được bật tự động bởi banner.

### Lifecycle và rendering

`session_start` có hasUI guard: banner ẩn sau 5 giây, render tên/màu theme hiện tại qua component factory (không cache ANSI, cắt theo visible width), cleanup session cũng xóa banner; cài AuroraEditor (extends CustomEditor), footer, fetch Git status ngay và mỗi 2,5 giây. Footer subscribe branch change để refresh/render. `session_shutdown` chạy cleanup callbacks để dọn timers/banner; subscription branch được dọn trong footer `dispose()`, phụ thuộc host gọi disposal. Dispose cũng dọn timers, unregister cleanup; disposed flag ngăn render muộn. `refreshingGitStats` ngăn fetch overlap; không abort git request đang chạy.

Editor giữ content/autocomplete từ super.render(), thay viền trên/dưới, không viền dọc/góc, tối thiểu ba dòng content. Terminal fullscreen chuyển viền dưới sang hàng footer đã dành sẵn; mode khác vẽ dưới editor. Footer chỉ hiển thị extension statuses (bao gồm Wiki status). Width dùng visibleWidth để fit badges; width <20 chỉ còn rail, ưu tiên bỏ cwd khi chật; usage badge quá dài bỏ tên và reset, nếu vẫn không vừa thì ẩn.

Đây là integration phụ thuộc layout `CustomEditor.render()` (tìm dòng rail bằng regex), `tui.mode` và footer APIs của host; cần kiểm tra khi nâng Pi, không chỉ test theme JSON. Theme fallback trả plain text khi ctx không còn hợp lệ.

### Inputs, Git và actions

- Context badge lấy getContextUsage; thinking lấy pi.getThinkingLevel; model/session từ ctx. Thiếu/stale API thường được catch để không crash rendering.
- Git dùng `pi.exec("git", ["-C", cwd, "status", "--porcelain=v1"], timeout 3000)`. Đếm added/modified/deleted/renamed/untracked/conflicted, không đọc file content hoặc log. Lỗi/non-repo trả null, bỏ badge; sạch hiển thị ✓. Badge stats gắn cùng branch nếu branch có sẵn.
- Viền dưới đọc [global contract](#contract-dùng-chung-với-aurora), không tự fetch auth/network. Màu theo remaining ≤5 error, ≤25 warning; stale thêm cached.
- `agent_start`/tool events đặt working message tiếng Việt; model_select notify provider/id; tool error notify thất bại. Các hooks có hasUI guard.
- `/aurora-themes` và `ctrl+shift+t` dùng getAllThemes/select/setTheme và có hasUI guard. Command không có UI in hướng dẫn chọn theme; shortcut không có UI bỏ qua. Picker không tự ghi settings trong extension và không đổi theme khi cancel.

### Sidebar và cây phiên v2

- `/sidebar` hoặc nút ≡ trên editor bật list câu hỏi rộng 33 cột trái/phải. Click chỉ cuộn transcript, không đổi leaf/gửi prompt. Mặc định đóng; fullscreen mới có mouse, dưới 84 cột tự ẩn. Compositor giữ editor/footer gốc, dọn widget/timer/output shim khi shutdown/reload.
- `/tree-v2` lấy cây thật từ session trong bộ nhớ, thu toàn bộ xử lý user cũ nhưng giữ câu hỏi và nhánh. Chỉ user cuối ancestry của leaf mở sẵn. Assistant một dòng ngay trên header; tool call/result chỉ tiêu đề, thinking gom thu sẵn; các sự kiện lùi thêm 2 cột. Không timestamp/tool output/số lỗi.
- **Enter điều hướng thật qua `ctx.navigateTree()`**, gồm từ kết quả tìm. User khôi phục text vào editor nếu trống, non-user tiếp tục sau entry. Space/click chỉ đọc/thu bung. `/tree` gốc giữ nguyên. Hộp summary có no-summary mặc định; tóm tắt chủ động có thể gọi model/ghi branch summary theo host. Hủy quay lại selection, leaf hiện tại no-op; sample không chuyển session thật.
- Nền panel/selection dùng `customMessageBg`/`selectedBg`, chữ/rail/thinking/tool/error dùng tokens active, không palette RGB riêng; đổi theme đọc lại mỗi render, giữ default/256 semantics.
- Private Pi 1.5.0 layout/UserMessage và workaround VTE 0.84.x là compatibility boundary, không patch core/settings. Chi tiết ở `packages/pi-learn-extensions/extensions/aurora/README.md`. `test:navigation` cần Pi đã cài; `test:navigation:pty` thêm pexpect, chỉ fixture/HOME tạm offline.

Điểm mở rộng: tool label map, badge layout, footer statuses và theme tokens. Giữ cleanup, width bounds, autocomplete và [usage contract](#contract-dùng-chung-với-aurora) khi thay editor. `tests/aurora/aurora-ui.test.mjs` kiểm banner, live theme tokens, width, cleanup và headless picker với host giả lập; vẫn cần thử terminal hẹp/fullscreen thủ công.

## Midnight Aurora theme

Source `packages/pi-learn-extensions/themes/midnight-aurora.json`, public name `midnight-aurora`, schema URL của Pi. `vars` cung cấp palette; `colors` map accent/border/status, message/tool panels, Markdown/syntax/thinking và bashMode; `export` map page/card/info backgrounds. Không có runtime state hoặc credential trong theme.

Aurora lấy tokens từ theme đang active và banner hiển thị tên thực tế. Khuyến nghị `system` để dùng cơ chế sinh màu/tự thích nghi của Pi; extension không tự đổi theme người dùng. `theme: "midnight-aurora"` giữ palette riêng, khai báo appearance dark và dự kiến nền terminal gần `#0b1020` (không đổi nền terminal). Chữ phụ/status được tăng độ sáng theo hướng giữ hue/chroma, vùng chọn tối hơn để chữ dễ đọc. `tests/theme/midnight-aurora.test.mjs` kiểm WCAG ≥4.5:1 cho các cặp chữ/nền khai báo và phân cấp dim/muted/text; không bảo đảm trên nền terminal bất kỳ hoặc xấp xỉ 256 màu. Khi thêm token/đổi tên phải kiểm tra host schema, extension consumers và ví dụ settings; reload rồi thử picker và rendering. JSON parse/contrast tests không thay schema/visual validation.

## External web search

Pi Learn không đóng gói web tools. README hướng dẫn cài riêng `pi-web-access`; không coi đây là dependency bắt buộc hoặc entrypoint do repo duy trì. Xem [package boundaries](../architecture/overview.md#package-boundaries).
