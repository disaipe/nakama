import React from "react"

import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"

export interface NavSecondaryItem {
  title: string
  icon: React.ReactNode
  /** Действие по клику; без него пункт является ссылкой `url`. */
  onSelect?: () => void
  url?: string
  isActive?: boolean
  badge?: React.ReactNode
  testId?: string
}

export function NavSecondary({
  items,
  ...props
}: { items: NavSecondaryItem[] } & React.ComponentPropsWithoutRef<typeof SidebarGroup>) {
  return (
    <SidebarGroup {...props}>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => (
            <SidebarMenuItem key={item.title}>
              {item.onSelect ? (
                <SidebarMenuButton isActive={item.isActive} data-testid={item.testId} onClick={item.onSelect}>
                  {item.icon}
                  <span>{item.title}</span>
                </SidebarMenuButton>
              ) : (
                <SidebarMenuButton asChild isActive={item.isActive}>
                  <a href={item.url ?? "#"} data-testid={item.testId}>
                    {item.icon}
                    <span>{item.title}</span>
                  </a>
                </SidebarMenuButton>
              )}
              {item.badge && <SidebarMenuBadge>{item.badge}</SidebarMenuBadge>}
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
