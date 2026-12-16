import '@testing-library/jest-dom/vitest'
import { afterEach } from 'vitest'
import { resetDbSessions } from '../src/renderer/src/features/database/lib/dbSession'

// Thẻ Cơ sở dữ liệu nhớ lựa chọn theo dự án trong module: mỗi ca kiểm thử bắt đầu từ phiên trống.
afterEach(() => resetDbSessions())
