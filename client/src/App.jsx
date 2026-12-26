import { lazy, Suspense } from 'react'
import { Routes, Route, Navigate, Outlet } from 'react-router-dom'
import { ConfigProvider } from 'antd'
import { useTranslation } from 'react-i18next'
import zhCN from 'antd/locale/zh_CN'
import enUS from 'antd/locale/en_US'
import ErrorBoundary from './components/ErrorBoundary'
import { AuthProvider, useAuth } from './context/AuthContext'
import { AppConfigProvider } from './context/AppConfigContext'

const Dashboard = lazy(() => import('./pages/Dashboard'))
const CreateApp = lazy(() => import('./pages/CreateApp'))
const UploadFiles = lazy(() => import('./pages/UploadFiles'))
const AppLogs = lazy(() => import('./pages/AppLogs'))
const AppMetrics = lazy(() => import('./pages/AppMetrics'))
const ProxyRoutes = lazy(() => import('./pages/ProxyRoutes'))
const ProxyDomains = lazy(() => import('./pages/ProxyDomains'))
const Login = lazy(() => import('./pages/Login'))

const theme = {
  token: {
    colorPrimary: '#A8341E',
    colorText: '#1A1714',
    colorTextSecondary: '#6B5F4D',
    colorBorder: '#D8CFBF',
    colorBgContainer: '#FBF7F0',
    borderRadius: 0,
    fontFamily: "Georgia, 'Times New Roman', serif",
    fontSize: 14,
    controlHeight: 38,
    wireframe: false,
  },
  components: {
    Layout: { headerBg: 'transparent', bodyBg: 'transparent' },
    Card: { colorBgContainer: 'transparent' },
    Button: { primaryShadow: 'none', defaultShadow: 'none' },
    Modal: { contentBg: '#FBF7F0', headerBg: '#FBF7F0' },
    Select: { optionSelectedBg: '#EDE6D8' },
    Popconfirm: { colorText: '#1A1714' },
  },
}

function RequireAuth() {
  const { user, checking } = useAuth()
  const { t } = useTranslation()
  if (checking) {
    return <div className="loading-line">{t('common.loading')}</div>
  }
  if (!user) {
    return <Navigate to="/login" replace />
  }
  return <Outlet />
}

function App() {
  const { i18n, t } = useTranslation()
  const antdLocale = i18n.language === 'zh' ? zhCN : enUS

  return (
    <ConfigProvider locale={antdLocale} theme={theme}>
      <AppConfigProvider>
        <AuthProvider>
          <ErrorBoundary>
            <Suspense fallback={<div className="loading-line" role="status">{t('common.loading')}</div>}>
              <Routes>
                <Route path="/login" element={<Login />} />
                <Route element={<RequireAuth />}>
                  <Route path="/" element={<ErrorBoundary compact><Dashboard /></ErrorBoundary>} />
                  <Route path="/create" element={<ErrorBoundary compact><CreateApp /></ErrorBoundary>} />
                  <Route path="/apps/:id/upload" element={<ErrorBoundary compact><UploadFiles /></ErrorBoundary>} />
                  <Route path="/apps/:id/logs" element={<ErrorBoundary compact><AppLogs /></ErrorBoundary>} />
                  <Route path="/apps/:id/metrics" element={<ErrorBoundary compact><AppMetrics /></ErrorBoundary>} />
                  <Route path="/routes" element={<ErrorBoundary compact><ProxyRoutes /></ErrorBoundary>} />
                  <Route path="/domains" element={<ErrorBoundary compact><ProxyDomains /></ErrorBoundary>} />
                </Route>
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </AuthProvider>
      </AppConfigProvider>
    </ConfigProvider>
  )
}

export default App
