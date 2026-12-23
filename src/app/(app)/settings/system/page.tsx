import Link from 'next/link';
import { redirect } from 'next/navigation';
import { sourceSheetUrl } from '@/lib/db/backend';
import { getPopulatedTabs } from '@/lib/db/init-db';
import { requirePageSession } from '@/lib/auth-guard';
import DatabaseInitCard from '../database-init-card';

/**
 * Settings → System: where the data lives and whether the app is healthy.
 * The admin's alone -- the source sheet and setting up the database are the
 * whole of it -- so anybody else, including an admin previewing another role,
 * is sent to their own settings rather than shown a page of "admin only".
 */
export default async function SystemSettingsPage() {
  const actor = await requirePageSession();
  if (actor.role !== 'admin') redirect('/settings/account');

  // Cannot reach the sheet: leave the button enabled rather than locking
  // the one control that repairs an uninitialised database.
  // Null on Postgres, where there is no sheet to open, set up or wipe.
  const sheetUrl = sourceSheetUrl();
  const populatedTabs = sheetUrl ? await getPopulatedTabs().catch((): string[] => []) : null;

  return (
    <>
      <div className="p-6 bg-white rounded-xl shadow-sm border border-gray-100 space-y-4">
        <h3 className="text-lg font-semibold border-b pb-2 text-gray-900">
          {sheetUrl ? 'คลังข้อมูลต้นทาง (Spreadsheet Transparency)' : 'ฐานข้อมูล'}
        </h3>

        {sheetUrl ? (
          <div>
            <p className="text-gray-600 mb-3 text-sm">
              Google Spreadsheet เล่มหลักที่ใช้เป็นฐานข้อมูล Single Source of Truth
            </p>
            <a
              href={sheetUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-block bg-green-600 text-white px-4 py-2 rounded-lg hover:bg-green-700 font-medium text-sm transition"
            >
              เปิดชีตต้นทาง (Google Sheets) ↗
            </a>
          </div>
        ) : (
          <p className="text-gray-600 text-sm">
            ข้อมูลอยู่ใน Postgres ส่วน Google Sheet เล่มเดิมหยุดอัปเดตตั้งแต่วันที่ย้าย
          </p>
        )}

        <div className="pt-3 border-t">
          <Link href="/api/status" target="_blank" className="text-sm text-blue-600 hover:underline">
            ตรวจสอบสถานะระบบ คิวการเขียน และ Cache (/api/status) ↗
          </Link>
        </div>
      </div>

      {populatedTabs && <DatabaseInitCard populatedTabs={populatedTabs} />}
    </>
  );
}
