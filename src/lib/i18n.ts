import type { Model } from './types';
export const lang = typeof navigator !== 'undefined' && navigator.language.startsWith('id') ? 'id' : 'en';
const id = lang === 'id';
const text = (en: string, indo: string) => id ? indo : en;
export const t = {
  agents:text('agents','agen'),
  active:text('Active','Aktif'), idle:text('Idle','Siaga'), error:text('Error','Galat'), offline:text('Offline','Luring'), online:text('Online','Daring'),
  subtitle:text('DSH & external agent activity','Aktivitas agen DSH & eksternal'), settings:text('Settings','Pengaturan'),
  loading:text('Loading activity…','Memuat aktivitas…'), failure:text('Could not refresh activity','Gagal memperbarui aktivitas'), retry:text('Retry','Coba lagi'),
  updated:(age:string)=>text(`Updated ${age} ago`,`Diperbarui ${age} lalu`),
  network:text('Agent network','Jaringan agen'), working:text('Working now','Sedang bekerja'),
  empty:text('No agents are working right now.','Tidak ada agen yang sedang bekerja.'),
  none:text('No activity recorded.','Belum ada aktivitas.'), external:text('External process','Proses eksternal'),
  running:text('Working','Bekerja'), lead:text('Lead','Utama'), run:text('Run','Tugas'), process:text('Process','Proses'),
  hubLead:{active:text('Lead · Working','Utama · Bekerja'),idle:text('Lead · Idle','Utama · Siaga'),error:text('Lead · Error','Utama · Galat'),offline:text('Lead · Offline','Utama · Luring')},
  kind:text('Kind','Jenis'), tool:text('Tool','Alat'), provider:text('Provider','Penyedia'),
  sessions:text('Lead sessions','Sesi utama'), runs:text('Active runs','Tugas aktif'), processes:text('Active processes','Proses aktif'),
  recent:text('Recent runs','Tugas terkini'), history:text('Recent external sessions','Sesi eksternal terkini'),
  lastError:text('Last error','Galat terakhir'), elapsed:text('Elapsed','Durasi'), session:text('Session ID','ID sesi'),
  parent:text('Parent session','Sesi induk'), start:text('Started','Mulai'), end:text('Ended','Selesai'),
  profile:text('Profile','Profil'), command:text('Command','Perintah'), activity:text('Last activity','Aktivitas terakhir'),
  yes:text('Yes','Ya'), no:text('No','Tidak'), local:text('Local','Lokal'), path:text('Path','Lokasi'),
  cancel:text('Cancel','Batal'), save:text('Save changes','Simpan perubahan'), close:text('Close','Tutup'),
  window:text('Error window (minutes)','Durasi galat (menit)'), interval:text('Refresh interval','Interval pembaruan'),
  hint:(n:number)=>text(`Error stays visible for ${n} minute${n===1?'':'s'}.`,`Galat ditampilkan selama ${n} menit.`),
  include:text('Include external agents','Sertakan agen eksternal'), hidden:text('Hidden lanes','Jalur tersembunyi'),
  theme:text('Theme','Tema'), system:text('System','Sistem'), dark:text('Dark','Gelap'), light:text('Light','Terang'),
  connection:text('DSH connection','Koneksi DSH'), test:text('Test connection','Uji koneksi'), tested:text('Checked','Diperiksa'),
  folder:text('Open state folder','Buka folder status'), setup:text('Run setup wizard again','Ulangi penyiapan'),
  wizard:text('Connect to DSH Desktop','Hubungkan ke DSH Desktop'), next:text('Continue','Lanjutkan'),
  intro:text('Agent Monitoring connects to DeepSeek Harness (DSH) Desktop to read live in-process agent activity. Agents outside DSH are detected natively, even when DSH is closed.', 'Agent Monitoring membaca aktivitas agen langsung dari DeepSeek Harness (DSH) Desktop. Agen eksternal terdeteksi secara lokal meskipun DSH ditutup.'),
  missing:text('Missing','Tidak ditemukan'), file:text('Bridge file','Berkas penghubung'), lanes:text('Visible lanes','Jalur terlihat'),
  install:text('This app bundles the DSH bridge and continuable providers. Install them into your DSH Desktop profile here; no repository clone is needed.', 'Aplikasi ini membawa bridge DSH dan provider continuable. Pasang ke profil DSH Desktop Anda di sini; tidak perlu clone repositori.'),
  installButton:text('Install DSH plugins','Pasang plugin DSH'),
  installing:text('Installing…','Memasang…'),
  pluginNotInstalled:text('Not installed','Belum terpasang'),
  pluginUpdateAvailable:text('Update available','Pembaruan tersedia'),
  pluginInstalled:text('Installed','Terpasang'),
  pluginUnavailable:text('Plugin resources unavailable','Berkas plugin tidak tersedia'),
  pluginStatusLabel:text('DSH plugins','Plugin DSH'),
  pluginVersion:(v:string)=>text(`Bundled ${v}`,`Bawaan ${v}`),
  externalOnly:text('Continue external-only','Lanjutkan hanya dengan agen eksternal'),
  warning:text('Continue with external agents only. DSH nodes will show offline until connected.', 'Lanjutkan hanya dengan agen eksternal. Agen DSH akan luring hingga terhubung.'),
  details:text('Node details','Detail agen'), inspector:text('Agent inspector','Detail agen'),
  overview:text('Live overview','Ringkasan langsung'), refresh:text('Refresh activity','Perbarui aktivitas'),
  demoMode:text('Demo preview','Pratinjau demo'), localFooter:text('Local observation · DSH + native processes','Pemantauan lokal · DSH + proses native'),
  localObservation:text('Observed locally on this Mac','Dipantau secara lokal di Mac ini'),
  stale:text('Showing the last available snapshot.','Menampilkan data terakhir yang tersedia.'),
  cwd:text('Directory','Direktori'), preset:text('Agent preset','Preset agen'),
  noRuns:text('No active runs.','Tidak ada tugas aktif.'), noProcesses:text('No active processes.','Tidak ada proses aktif.'),
  unknown:text('Unknown','Belum diketahui'), detected:text('Detected','Terdeteksi'), heartbeat:text('Heartbeat age','Usia heartbeat'), version:text('DSH version','Versi DSH'),
  seconds:text('seconds','detik'), saving:text('Saving…','Menyimpan…'), checking:text('Checking…','Memeriksa…'),
  invalidNumber:text('Enter a valid number for both intervals.','Masukkan angka yang valid untuk kedua interval.'),
  windowHelp:text('Errors remain visible for this duration. Default: 5 minutes. Values are limited to 10 seconds–24 hours.','Galat tetap terlihat selama durasi ini. Bawaan: 5 menit. Nilai dibatasi antara 10 detik–24 jam.'),
  externalHelp:text('Detect Claude and Codex processes running outside DSH.','Deteksi proses Claude dan Codex yang berjalan di luar DSH.'),
  hiddenHelp:text('Checked lanes are hidden from the graph and working list.','Jalur yang dicentang disembunyikan dari grafik dan daftar aktivitas.'),
  setupEyebrow:text('Welcome / connection setup','Selamat datang / penyiapan koneksi'),
  installTitle:text('Set up the DSH bridge','Siapkan penghubung DSH'),
  kinds:{lead:text('Lead','Utama'),claude:'Claude',codex:'Codex',specialist:text('Specialist','Spesialis'),fork:'Fork',generic:text('Generic','Umum')},
  outcomes:{running:text('Running','Berjalan'),completed:text('Completed','Selesai'),error:text('Error','Galat'),refusal:text('Refused','Ditolak'),aborted:text('Aborted','Dibatalkan'),'max-tokens':text('Token limit','Batas token')},
  switchModel:text('Switch model (graceful)','Ganti model (halus)'),
  switchGrace:text('The run stays open. The current turn is allowed to reach its boundary before the new model takes over; a turn that does not finish is stopped and its cost is reported.',
    'Proses tetap terbuka. Giliran saat ini diizinkan mencapai batasnya sebelum model baru digunakan; giliran yang tidak selesai dihentikan dan biayanya dilaporkan.'),
  switchRunning:text('Switching...','Mengganti...'),
  demo:text('Demo: toggle DSH','Demo: ubah status DSH')
};
export function duration(ms:number|null) {
  if (ms == null) return '—';
  const s = Math.max(0, Math.floor(ms/1000));
  const m = Math.floor(s/60);
  return (m>=60 ? `${Math.floor(m/60)}${id?'j':'h'} ` : '') + (m ? `${m%60}m ` : '') + `${s%60}${id?'d':'s'}`;
}
export const model = (m:Model|null) => m ? `${m.provider}/${m.model}` : '—';
const formatter = new Intl.DateTimeFormat(lang,{dateStyle:'medium',timeStyle:'medium'});
export const date = (ms:number|null) => ms == null ? '—' : formatter.format(ms);
