<script setup lang="ts">
import { ElMessage } from 'element-plus'

definePageMeta({ layout: 'admin' })
useHead({ title: '设置 · Enevts Admin' })

const requestFetch = useRequestFetch()

const { data, pending, error, refresh } = await useAsyncData(
  'admin-settings',
  () => requestFetch<any>('/api/admin/settings'),
)

const { data: faceStatus, refresh: refreshFaceStatus } = await useAsyncData(
  'admin-face-status',
  () => requestFetch<any>('/api/admin/face/status'),
)

const faceForm = reactive({
  enabled: false,
  groups: '',
})
const faceFormInitialized = ref(false)

watch(faceStatus, (value) => {
  if (faceFormInitialized.value || !value?.enabled || !value?.configured) return
  faceForm.enabled = value.identifyControlEnabled === true
  faceForm.groups = Array.isArray(value.identifyGroups) ? value.identifyGroups.join(', ') : ''
  faceFormInitialized.value = true
}, { immediate: true })

const savingFace = ref(false)

async function saveFaceConfig() {
  savingFace.value = true
  try {
    const groups = faceForm.groups
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)

    const result = await $fetch<any>('/api/admin/face/identify', {
      method: 'PATCH',
      body: { enabled: faceForm.enabled, groups },
    })

    faceForm.groups = (result.identifyGroups || []).join(', ')
    ElMessage.success('1:N 设置已保存并同步到人脸服务')
    await refreshFaceStatus()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '保存 1:N 设置失败'))
  } finally {
    savingFace.value = false
  }
}

const form = reactive({
  domains: '',
  autoProvision: true,
  heartbeat: 60,
  maxFuture: 300,
  maxAge: 30,
  exitEnabled: true,
  brand: '',
})

const initialized = ref(false)

watch(data, (value) => {
  if (initialized.value || !value?.settings) return
  form.domains = (value.settings.allowedEmailDomains || []).join(', ')
  form.autoProvision = value.settings.autoProvision
  form.heartbeat = value.settings.heartbeatIntervalSecDefault
  form.maxFuture = value.settings.eventMaxFutureSec
  form.maxAge = value.settings.eventMaxAgeDays
  form.exitEnabled = value.settings.attendanceExitEnabled !== false
  form.brand = value.settings.terminalBrand || ''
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
        attendanceExitEnabled: form.exitEnabled,
        terminalBrand: form.brand.trim(),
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
      style="margin-bottom: 12px;"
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

          <el-form-item label="离场打卡（进出双向）">
            <el-switch
              v-model="form.exitEnabled"
              active-text="支持进入 + 离场"
              inactive-text="仅签到（无离场）"
            />
            <div class="muted" style="font-size: 12px; margin-top: 4px;">
              只有入口打卡终端、没有离场终端时请关闭。关闭后看板不再显示“在场/未签退”，改为“已签到”，离场列显示“不支持”。
            </div>
          </el-form-item>

          <el-form-item label="站点附加标识（终端固定显示 Powered by QEStudio，这里填写追加内容）">
            <el-input
              v-model="form.brand"
              maxlength="120"
              placeholder="例如：示例学校，留空只显示 Powered by QEStudio"
              clearable
            />
          </el-form-item>

          <el-button type="primary" :loading="saving" @click="save">保存设置</el-button>
        </el-form>
      </el-card>

      <el-card shadow="never" style="margin-top: 8px;">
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

          <div class="face-config">
            <div class="card-head" style="margin-bottom: 10px;">
              <h3>1:N 识别设置</h3>
              <el-tag :type="faceStatus.identifyEnabled ? 'warning' : 'info'" effect="light">
                {{ faceStatus.identifyEnabled ? '生效中' : '未生效' }}
              </el-tag>
            </div>

            <el-alert
              v-if="faceStatus.identifyControlEnabled && !faceStatus.identifyServiceEnabled"
              type="warning"
              :closable="false"
              show-icon
              title="控制面已开启 1:N，但人脸服务尚未开启；点下方保存可把两边同步。"
              style="margin-bottom: 10px;"
            />
            <el-alert
              v-if="!faceStatus.identifyControlEnabled && faceStatus.identifyServiceEnabled"
              type="warning"
              :closable="false"
              show-icon
              title="人脸服务已开启 1:N，但控制面不会签发票据；点下方保存可把两边同步。"
              style="margin-bottom: 10px;"
            />

            <el-form label-position="top" @submit.prevent>
              <el-form-item label="开启 1:N 人脸识别（默认启用；关闭后只允许 1:1）">
                <el-switch v-model="faceForm.enabled" />
                <span class="muted" style="margin-left: 10px; font-size: 12px;">
                  默认启用 1:N 纯刷脸；1:1（人员 UID 核验）是可按设备在终端侧选择的可选模式。L2 设备始终关闭 1:N，仅 1:1 + 卡/PIN。
                </span>
              </el-form-item>
              <el-form-item label="允许检索的分组白名单（逗号分隔；留空表示所有分组）">
                <el-input
                  v-model="faceForm.groups"
                  placeholder="例如 floor-3, floor-4"
                  clearable
                />
              </el-form-item>
              <el-button type="primary" :loading="savingFace" @click="saveFaceConfig">
                保存 1:N 设置
              </el-button>
            </el-form>

            <p class="muted" style="margin-top: 10px; font-size: 12px;">
              保存后会先把配置推给人脸服务（立即生效并持久化），成功后写入控制面数据库并记审计。
              环境变量 <code class="mono">FACE_IDENTIFY_ENABLED</code> /
              <code class="mono">FACE_IDENTIFY_GROUPS</code> 只作为从未在网页保存过时的默认值。
            </p>
          </div>

          <p class="muted" style="margin-top: 10px; font-size: 12px;">
            控制面只保存 subject 映射、同意和审计；图像与模板在独立人脸服务内加密存储。
            接入流程与密钥轮换见 <NuxtLink to="/docs/face">人脸服务文档</NuxtLink>。
          </p>
        </template>
      </el-card>

      <el-card shadow="never" style="margin-top: 8px;">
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
  margin-bottom: 0;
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
  gap: 8px;
  margin-top: 10px;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  background: var(--bg, #f7f8fa);
  border-radius: 10px;
}

.stat span {
  color: var(--muted);
  font-size: 12px;
}

.stat strong {
  font-size: 18px;
}

.face-config {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--border, #e5e7eb);
}

.face-config h3 {
  margin: 0;
  font-size: 15px;
}

:deep(.el-card__header) {
  padding: 8px 12px;
}

:deep(.el-card__body) {
  padding: 10px 12px;
}

.el-card :deep(.el-form-item) {
  margin-bottom: 8px;
}

.el-card :deep(.el-divider--horizontal) {
  margin: 12px 0;
}

</style>
