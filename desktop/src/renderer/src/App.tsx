import { ReactNode, createContext, useContext, useEffect, useState } from "react";
import type { AppInfoDto, BoxAction, SettingsDto } from "../../shared/types";
import { api } from "./api";
import { ErrorBox } from "./ui";
import { DeskShell } from "./DeskShell";
import type {WalletView} from '../../shared/api';
import {WalletSetup, WalletUnlock} from './screens/WalletSetup';
import {WalletFiles} from './screens/WalletFiles';
import {WalletHome} from './screens/WalletHome';
import { Safety } from './screens/Safety';
import { FirstRun } from "./screens/FirstRun";
import { Boxes, ImportBox } from "./screens/Boxes";
import { BoxDetail } from "./screens/BoxDetail";
import { ActionFlow } from "./screens/ActionFlow";
import { BackupFlow, Receive } from "./screens/BackupFlow";
import { Ledger } from "./screens/Ledger";
import { SettingsScreen } from "./screens/SettingsScreen";
import { ComingSoon, soonTitles, isSoon, type SoonPage } from './screens/ComingSoon';

export type Screen =
  | { name: 'wallet'|'backup-wallet'|'restore-wallet'|'safety'|'agents'|'boxes'|'settings'|SoonPage }
  | { name: "import"; chain?: boolean }
  | { name: "box"; boxId: string; ticket?: boolean }
  | { name: "action"; boxId: string; action: BoxAction }
  | { name: "backup"; boxId: string }
  | { name: "receive" }
  | { name: "ledger" };

interface Ctx {
  go: (screen: Screen) => void;
  settings: SettingsDto | null;
  reloadSettings: () => void;
  refreshBoxes: () => void;
  boxesTick: number;
}

const Nav = createContext<Ctx>({ go: () => {}, settings: null, reloadSettings: () => {}, refreshBoxes: () => {}, boxesTick: 0 });
export const useNav = (): Ctx => useContext(Nav);

export function App() {
  const [info, setInfo] = useState<AppInfoDto | null>(null);
  const [settings, setSettings] = useState<SettingsDto | null>(null);
  const [fatal, setFatal] = useState<unknown>(null);
  const [screen, setScreen] = useState<Screen>({ name: 'wallet' });
  const [wallet,setWallet]=useState<WalletView|null>(null),[proof,setProof]=useState(false),[redirect,setRedirect]=useState(false);
  const go=(s:Screen)=>{if(!wallet?.exists&&['receive','backup','action','ledger'].includes(s.name)){setRedirect(true);setScreen({name:'wallet'});return;}setRedirect(false);setScreen(s);};
  const [boxesTick, setBoxesTick] = useState(0);
  const [sectionVisit, visit] = useState(0);

  const loadSettings = () => api.invoke("settings", undefined).then(setSettings, setFatal);
  useEffect(() => {
    api.invoke("info", undefined).then(setInfo, setFatal);
    loadSettings();
    const locked=()=>{void api.invoke('walletStatus',undefined).then(setWallet,setFatal);};
    window.addEventListener('boxsv:locked',locked);locked();return ()=>window.removeEventListener('boxsv:locked',locked);
  }, []);

  if (fatal) return <div className="center"><ErrorBox error={fatal} /></div>;
  if (!settings || !info || !wallet) return <div className="center muted">Opening the wallet…</div>;
  const walletSection=['wallet','backup-wallet','restore-wallet'].includes(screen.name);
  const setup=screen.name==='wallet'&&(!wallet.exists||proof);
  const locked=wallet.exists&&!wallet.unlocked&&!setup;

  const nav = info.collection.kind === "fixture" ? "Fixture collection (network 0): these are not real, saleable Boxes." : `Collection ${info.collection.collectionId.slice(0, 8)}…`;
  const tabs: [string, Screen][] = [["Boxes", { name: "boxes" }], ["Receive", { name: "receive" }], ["Ledger", { name: "ledger" }], ["Settings", { name: "settings" }]];
  const active = (s: Screen) => (s.name === "boxes" ? screen.name === "boxes" || screen.name === "box" || screen.name === "action" || screen.name === "backup" || screen.name === "import" : screen.name === s.name);

  return (
    <Nav.Provider value={{ go, settings, reloadSettings: loadSettings, refreshBoxes: () => setBoxesTick((t) => t + 1), boxesTick }}>
      <DeskShell ready={!locked&&!proof} section={walletSection?'Wallet':isSoon(screen.name)?soonTitles[screen.name]:screen.name==='settings'?'Settings':screen.name==='agents'?'Agents':screen.name==='safety'?'Safety':'BoxSV'} onSection={name=>{visit(i=>i+1);go({name})}} collection={nav} broadcast={settings.allowBroadcast} onLock={wallet.exists ? () => { api.invoke('lockWallet', undefined).then(setWallet, () => {}); } : undefined}>
          {!locked&&!setup&&!isSoon(screen.name) && <nav className="subnav" aria-label="BoxSV" hidden={!settings.firstRunAcknowledgedAt || walletSection || ['agents','settings','safety'].includes(screen.name)}>
            {tabs.filter(([,s])=>s.name!=='settings').map(([label, s]) => (
              <button key={s.name} aria-current={active(s) ? 'page' : undefined} className={active(s) ? "active" : ""} onClick={() => go(s)}>
                {label}
              </button>
            ))}
          </nav>}

          {setup ? <WalletSetup redirect={redirect} onProof={v=>{setProof(true);setWallet(v);}} onOpen={()=>setProof(false)}/> : locked ? <WalletUnlock onUnlock={setWallet}/> : screen.name==='backup-wallet'||screen.name==='restore-wallet' ? <WalletFiles key={screen.name} backup={screen.name==='backup-wallet'} wallet={wallet} update={setWallet} done={()=>go({name:'wallet'})}/> : screen.name==='wallet' ? <WalletHome address={wallet.address} backup={wallet.backup} folder={wallet.backup?.folder??null}/> : !settings.firstRunAcknowledgedAt ? (
            <FirstRun />
          ) : screen.name === 'safety' || screen.name==='agents' ? <Safety key={screen.name+sectionVisit} initial={screen.name}/> : screen.name === "boxes" ? (
            <Boxes key={sectionVisit} />
          ) : screen.name === "import" ? (
            <ImportBox chain={screen.chain} />
          ) : screen.name === "box" ? (
            <BoxDetail boxId={screen.boxId} initialTicket={screen.ticket} />
          ) : screen.name === "action" ? (
            <ActionFlow key={`${screen.boxId}-${screen.action}`} boxId={screen.boxId} action={screen.action} />
          ) : screen.name === "backup" ? (
            <BackupFlow boxId={screen.boxId} />
          ) : screen.name === "receive" ? (
            <Receive />
          ) : screen.name === "settings" ? (
            <SettingsScreen info={info}/>
          ) : isSoon(screen.name) ? <ComingSoon page={screen.name}/> : (
            <Ledger />
          )}
      </DeskShell>
    </Nav.Provider>
  );
}

export function Back({ to, label = "Back" }: { to: Screen; label?: string }) {
  const { go } = useNav();
  return (
    <button className="link" onClick={() => go(to)}>
      ← {label}
    </button>
  );
}

export function Title({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <h1>{children}</h1>
      {sub ? <div className="muted small">{sub}</div> : null}
    </div>
  );
}
