import { Sidebar } from '@/components/layout/sidebar'
import { Header } from '@/components/layout/header'
import { getEnvironment } from '@/lib/env'

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const environment = getEnvironment()

  return (
    <div className="flex h-full">
      <Sidebar environment={environment} />
      <div className="flex flex-1 flex-col overflow-hidden">
        <Header />
        <main className="flex flex-1 flex-col overflow-auto">
          {children}
        </main>
      </div>
    </div>
  )
}
