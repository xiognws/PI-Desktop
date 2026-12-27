import { computed, ref } from 'vue'
import { toast } from '@/composables/useToast'

/** 文案里出现这些词就按失败提示（错误常驻 + 可复制），而不是一闪而过的成功条。 */
const ERROR_HINT = /失败|错误|无法|未通过|异常|出错|拒绝/

/**
 * 把视图里原有的 `message` / `error` 文案接到全局轻提示上。
 *
 * 以前 10 个视图各写一行 `message.value = '…'`、位置还不一样（有的顶部有的底部），
 * 失败也只有一句话、没法复制。现在这些 ref 照样能读写（逻辑里 `announce(message.value)`
 * 不受影响），但每次赋值都会弹一条 toast：成功 4s 自动消失，失败常驻并带「复制」。
 * 表单字段级的校验仍留在字段旁边（不经过这里）。
 */
export function useFeedbackRef(defaultTone: 'success' | 'error' | 'info' = 'info') {
  const state = ref('')
  return computed<string>({
    get: () => state.value,
    set: (value: string) => {
      state.value = value
      if (!value) return
      const tone = defaultTone === 'error' || ERROR_HINT.test(value) ? 'error' : defaultTone
      if (tone === 'error') toast.error(value)
      else if (tone === 'success') toast.success(value)
      else toast.info(value)
    },
  })
}
