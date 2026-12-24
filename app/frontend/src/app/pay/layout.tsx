import { ServiceStatusBanner } from "@/components/ServiceStatusBanner";

/**
 * Layout for /pay. The client-side page and page-metadata are handled at the page level.
 */

interface PayLayoutProps {
  children: React.ReactNode;
}

export default function PayLayout({ children }: PayLayoutProps) {
  return (
    <>
      <div className="container mx-auto max-w-2xl px-4 empty:hidden">
        <ServiceStatusBanner className="mt-6" />
      </div>
      {children}
    </>
  );
}
