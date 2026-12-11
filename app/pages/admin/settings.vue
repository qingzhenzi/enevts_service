<script setup lang="ts">
import { ElMessage } from 'element-plus'

definePageMeta({ layout: 'admin' })
useHead({ title: '设置 · Enevts Admin' })

const requestFetch = useRequestFetch()

const { data, pending, error, refresh } = await useAsyncData(
  'admin-settings',
  () => requestFetch<any>('/api/admin/settings'),
)

const { data: faceStatus } = await useAsyncData(
  'admin-face-status',
  () => requestFetch<any>('/api/admin/face/status'),
)

const form = reactive({
  domains: '',
  autoProvision: true,
  heartbeat: 60,
  maxFuture: 300,
  maxAge: 30,
})

const initialized = ref(false)

watch(data, (value) => {
  if (initialized.value || !value?.settings) return
  form.domains = (value.settings.allowedEmailDomains || []).join(', ')
  form.autoProvision = value.settings.autoProvision
  form.heartbeat = value.settings.heartbeatIntervalSecDefault
  form.maxFuture = value.settings.eventMaxFutureSec
  form.maxAge = value.settings.eventMaxAgeDays
  initialized.value = true
}, { immediate: true })

const saving = ref(false)

async function save() {
  saving.value = true
  try {
    const domains = form.domains
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)

    await $fetch('/api/admin/settings', {
      method: 'PATCH',
      body: {
        allowedEmailDomains: domains,
        autoProvision: form.autoProvision,
        heartbeatIntervalSecDefault: Number(form.heartbeat),
        eventMaxFutureSec: Number(form.maxFuture),
        eventMaxAgeDays: Number(form.maxAge),
      },
    })

    ElMessage.success('设置已保存')
    await refresh()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '保存失败'))
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>设置</h1>
        <p class="muted">软件层配置，保存后立即生效（多实例最多 10 秒缓存）</p>
      </div>
      <span class="muted">仅管理员可见</span>
    </header>

    <el-alert
      v-if="error"
      type="error"
      :closable="false"
      show-icon
      title="加载失败"
      :description="apiErrorMessage(error)"
      style="margin-bottom: 16px;"
    />

    <el-card v-else-if="pending" shadow="never">
      <el-skeleton :rows="4" animated />
    </el-card>

    <template v-else-if="data">
      <el-card shadow="never">
        <template #header>
          <div class="card-head">
            <h2>登录与注册</h2>
            <span class="muted">
              Microsoft tenant <code class="mono">{{ data.tenant }}</code> · 超级管理员 {{ data.superAdminCount }} 个{{
                data.superAdminFromEnv ? '（SUPER_ADMIN_EMAILS 已配置）' : ''
              }}
            </span>
          </div>
        </template>

        <el-form label-position="top" @submit.prevent="save">
          <el-form-item label="允许登录的邮箱域名（逗号分隔，留空表示不限制）">
            <el-input v-model="form.domains" placeholder="example.com, subsidiary.example.com" />
          </el-form-item>

          <el-form-item>
            <el-switch
              v-model="form.autoProvision"
              active-text="首次登录时自动创建用户"
              inactive-text="关闭后仅已存在的用户能登录"
            />
          </el-form-item>

          <el-divider content-position="left">设备与打卡</el-divider>

          <el-row :gutter="16">
            <el-col :span="8">
              <el-form-item label="新设备默认心跳间隔（秒）">
                <el-input-number v-model="form.heartbeat" :min="5" :max="86400" controls-position="right" style="width: 100%;" />
              </el-form-item>
            </el-col>
            <el-col :span="8">
              <el-form-item label="occurredAt 允许超前（秒）">
                <el-input-number v-model="form.maxFuture" :min="0" :max="86400" controls-position="right" style="width: 100%;" />
              </el-form-item>
            </el-col>
            <el-col :span="8">
              <el-form-item label="允许补录天数">
                <el-input-number v-model="form.maxAge" :min="1" :max="3650" controls-position="right" style="width: 100%;" />
              </el-form-item>
            </el-col>
          </el-row>

          <el-button type="primary" :loading="saving" @click="save">保存设置</el-button>
        </el-form>
      </el-card>

      <el-card shadow="never" style="margin-top: 16px;">
        <template #header>
          <div class="card-head">
            <h2>人脸服务</h2>
            <el-tag v-if="faceStatus?.enabled" :type="faceStatus.reachable ? 'success' : 'danger'" effect="light">
              {{ faceStatus.reachable ? '可用' : '不可达' }}
            </el-tag>
            <el-tag v-else type="info" effect="light">未启用</el-tag>
          </div>
        </template>

        <el-alert
          v-if="!faceStatus?.enabled"
          type="info"
          :closable="false"
          show-icon
          title="人脸服务未启用"
          description="设置 FACE_ENABLED=true，并配置 FACE_SERVICE_URL、票据/回执密钥后重启控制面。"
        />

        <template v-else>
          <el-descriptions :column="2" size="small" border>
            <el-descriptions-item label="配置">
              <el-tag :type="faceStatus.configured ? 'success' : 'warning'" effect="light">
                {{ faceStatus.configured ? '完整' : '不完整' }}
              </el-tag>
            </el-descriptions-item>
            <el-descriptions-item label="分析引擎">{{ faceStatus.provider || '—' }}</el-descriptions-item>
            <el-descriptions-item label="版本">{{ faceStatus.version || '—' }}</el-descriptions-item>
            <el-descriptions-item label="1:N">
              <el-tag :type="faceStatus.identifyEnabled ? 'warning' : 'info'" effect="light">
                {{ faceStatus.identifyEnabled ? '已开启' : '关闭' }}
              </el-tag>
              <span v-if="faceStatus.identifyControlEnabled && !faceStatus.identifyServiceEnabled" class="muted" style="margin-left: 6px;">
                控制面已开，人脸服务未开
              </span>
            </el-descriptions-item>
            <el-descriptions-item label="默认分组">{{ faceStatus.defaultGroup || '—' }}</el-descriptions-item>
            <el-descriptions-item label="1:N 白名单">{{ faceStatus.identifyGroups?.join(', ') || '—' }}</el-descriptions-item>
          </el-descriptions>

          <p v-if="faceStatus.serviceUrl" class="muted mono" style="font-size: 12px; margin-top: 10px;">
            {{ faceStatus.serviceUrl }}
          </p>
          <el-alert
            v-if="faceStatus.error"
            type="error"
            :closable="false"
            show-icon
            :title="faceStatus.error"
            style="margin-top: 10px;"
          />

          <div class="stat-grid">
            <div class="stat">
              <span>已启用</span>
              <strong>{{ faceStatus.counts?.active ?? 0 }}</strong>
            </div>
            <div class="stat">
              <span>待采集</span>
              <strong>{{ faceStatus.counts?.pending ?? 0 }}</strong>
            </div>
            <div class="stat">
              <span>删除中</span>
              <strong>{{ faceStatus.counts?.delete_pending ?? 0 }}</strong>
            </div>
            <div class="stat">
              <span>已删除</span>
              <strong>{{ faceStatus.counts?.deleted ?? 0 }}</strong>
            </div>
          </div>

          <p class="muted" style="margin-top: 10px; font-size: 12px;">
            控制面只保存 subject 映射、同意和审计；图像与模板在独立人脸服务内加密存储。
            接入流程与密钥轮换见 <NuxtLink to="/docs/face">人脸服务文档</NuxtLink>。
          </p>
        </template>
      </el-card>

      <el-card shadow="never" style="margin-top: 16px;">
        <template #header>
          <div class="card-head">
            <h2>环境变量级设置</h2>
          </div>
        </template>
        <p class="muted">
          Microsoft tenant 与超级管理员由环境变量控制，改动需要重启服务：
          <code class="mono">NUXT_OAUTH_MICROSOFT_TENANT</code>、
          <code class="mono">SUPER_ADMIN_EMAILS</code>。
        </p>
      </el-card>
    </template>
  </section>
</template>

<style scoped>
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.card-head h2 {
  margin: 0;
}

.card-head .muted {
  font-size: 12px;
}

.stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 12px;
  margin-top: 14px;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px;
  background: var(--bg, #f7f8fa);
  border-radius: 10px;
}

.stat span {
  color: var(--muted);
  font-size: 12px;
}

.stat strong {
  font-size: 20px;
}
</style>
