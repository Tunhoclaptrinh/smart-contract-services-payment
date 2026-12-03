# TV5 gửi TV4 — sau xác nhận Phase 2.4

Trạng thái: bản soạn, chưa gửi thay người dùng.

Mình đã nối bước GET milestone → GET executions/{contractId} → GET payment-eligibility;
eligible=true thì GET Decision. Giữ nguyên ID, token và request ID. Eligibility=false trả
409 MILESTONE_NOT_ELIGIBLE; kể cả RELEASE/PENALTY hợp lệ vẫn giữ 503 trước bước ghi lệnh.
MILESTONE_ID_VERIFIED chưa bật.

Cảm ơn thông tin canonical ID và quyền. Phần còn cần TV4 triển khai/chốt:

1. Nguồn members có userId, side và duty nếu có; API hiện không trả danh sách này. Mình không
   suy từ pending.subject và không dựng thành viên giả để tạo PayableMilestone.
2. Gửi SCW_MILESTONE_FACTS_V1 tới Decision bằng ngữ cảnh tổ chức bên mua, nhận decision.made
   và lưu evaluationId/quyết định/số tiền/hash hoặc đủ tham chiếu để đối chiếu kết quả đã lưu.
3. Hợp đồng reservation: kiểm lại điều kiện + chuyển PAYMENT_REQUESTED trong cùng transaction;
   pin evaluationId, decisionSha256, payableVnd và gắn mã yêu cầu/idempotency. Cho mình path,
   method, body, quyền, response và lỗi cụ thể; chưa tự đặt endpoint.
4. Cơ chế tra reservation sau timeout, hoàn tất/hoàn tác đúng reservation khi lỗi rõ, bảo vệ
   khỏi ghi chứng từ/tranh chấp/chấm lại trong lúc khóa; retry không tạo khóa/lệnh trùng.
5. Khi có phần facts, cùng chạy test qua gateway cho ID demo và import: cùng ID ở Execution,
   facts, evaluation lưu thật, GET Decision và event. Token bên mua phải đọc được evaluation.
6. GET /executions/summary và commit/PR trên main khi sẵn sàng; seed Data Pack local cần ghi
   rõ commit đã merge để tránh lấy phần chỉ có trong checkout.

Phần membership/quyền finance ngoài danh sách và ADMIN_AUDITOR cần chốt nhất quán với ma trận
quyền chung; số chi 0 vẫn chưa có quyết định thay đổi. Mình không sửa chassis hoặc nghiệp vụ TV4.
