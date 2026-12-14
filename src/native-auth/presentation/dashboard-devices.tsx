import type { DashboardDevice } from "../infrastructure/dashboard-devices.js";

export function DashboardDevices({
  devices,
}: {
  devices: readonly DashboardDevice[];
}) {
  return (
    <section aria-labelledby="dashboard-devices-heading">
      <h2 id="dashboard-devices-heading">دستگاه‌های متصل به حساب</h2>
      {devices.length === 0 ? (
        <p>هنوز دستگاهی به این حساب وصل نشده است.</p>
      ) : (
        <>
          <p>تعداد دستگاه‌ها: {devices.length.toLocaleString("fa-IR")}</p>
          <ul>
            {devices.map(({ name }, index) => (
              <li key={index}>
                <bdi>{name ?? "دستگاه بدون نام"}</bdi>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
