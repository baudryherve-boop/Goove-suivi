# Architecture de Govee Suivi

L'appli est une page web (`www/`) emballée par Capacitor, plus un plugin Android maison (`plugins/govee-bg/`) pour tout ce qui doit tourner appli fermée.

## Côté Android (`plugins/govee-bg/android/…/fr/govee/bg/`)

| Fichier | Rôle |
|---|---|
| `GoveeScanService` | Service au premier plan : écoute les annonces 0xEC88, écrit une mesure par sonde et par intervalle dans le tampon, garde la dernière annonce de chaque sonde (`LIVE`), relance le scan (Bluetooth rallumé, 5 min sans mesure, toutes les 20 min). |
| `SampleStore` | Tampon fichier. `drain()` rend un morceau (1 Mo au plus) sans l'effacer, `ack(bytes)` l'efface une fois enregistré par l'appli. |
| `HistoryDownloader`, `HistorySchedule` | Lecture de la mémoire des sondes (GATT chiffré), planifiée par alarme exacte. |
| `Alerts`, `Widgets` | Alertes et widgets calculés dans le service. |
| `BootReceiver` | Relance au démarrage du téléphone et après chaque mise à jour de l'APK. |
| `PacPilot`, `PacPilotReceiver` | Pilotage de la PAC appli fermée : toutes les 10 min (depuis le service), état Netatmo (`homestatus`), consigne du plan envoyée en manuel pour 2 h au plus (retour seul au planning si tout s'arrête), alertes (injoignable 30 min, hors-gel/arrêt non demandé, garde-fou, plan à valider), reprise en main, pause. Boutons des notifications. Préférences `govee_pac`. Absence : la consigne descend jusqu'à la température choisie, le garde-fou ne surveille que celle-ci, et une notification propose de prolonger de 24 h si le téléphone n'entend pas les sondes à l'approche du retour. Chaque consigne déborde de 15 min sur la tranche suivante, pour ne pas repasser par le planning. |
| `RecentBins` | Températures des 3 derniers jours en sommes par quart d'heure et par sonde (le tampon de `SampleStore`, lui, est vidé par l'appli). |
| `PacCalc` | Refait le plan de chauffe appli fermée, environ une fois par heure : contexte confié par l'appli (`govee_pac_ctx.json`), `RecentBins`, Netatmo et Open-Meteo, puis `www/fond.html` dans une WebView sans affichage. En cas d'échec, l'ancien plan reste en place (12 h au plus). |
| `GoveeBgPlugin` | Pont vers le JavaScript : `start`, `stop`, `status`, `drain`, `ack`, `live`, `setAlerts`, `notifyUser`, `updateWidgets`, `setHistory`, `runHistory`, `historyStatus`, `requestBatteryExemption`, `pacPilotSet`, `pacPilotStatus`, `pacPilotCmd`. |

## Côté page (`www/`)

Pas de bundler. Les scripts sont des scripts classiques chargés dans cet ordre, et **partagent leurs déclarations de premier niveau** (`const`, `let`, `function`) :

| Ordre | Fichier | Contenu | Utilise surtout |
|---|---|---|---|
| 1 | `index.html` (script en ligne) | Noyau : réglages (`settings`, `meta`, `store`), sondes (`sensors`), IndexedDB (`dbAdd`, `dbRange`, `dbFlush`…), Bluetooth de l'appli, courbes, onglets, arrière-plan (`drainBg`, `pollLive`), démarrage (`bootDone`) | — |
| 2 | `js/zoom.js` | Zoom au pincement des graphiques | `drawChart`, `drawDia`… |
| 3 | `js/meteo.js` | Open-Meteo, capteur virtuel `EXT` | `mergeSamples`, `renderAll` |
| 4 | `js/volets.js` | Soleil et scénario de volets | `meteoCfg` |
| 5 | `js/carte.js` | Carte de chaleur, couches, mode Rejouer | `sensors`, `volets`, `modele.js` |
| 6 | `js/modele.js` | Modèle thermique (murs, portes, vitrages, soleil) | `geo`, `carte` |
| 7 | `js/agrege.js` | Moyennes au quart d'heure (magasin `q15`, 3 ans), série longue de la vue « 1 an » | `db`, `store` |
| 8 | `js/analyses.js` | Onglet Analyses, `bins` (35 jours au quart d'heure), prévisions | `q15Sync`, `q15Read` |
| 9 | `js/editeur.js` | Réglages du modèle et éditeur du calque | `thermo`, `geo` |
| 10 | `js/natif.js` | Alertes et widgets transmis au service | `BG` |
| 11 | `js/sauvegarde.js` | Sauvegarde / restauration (`.json.gz`) | `db`, `shareBlob` |
| 12 | `js/historique.js` | Mémoire des sondes depuis l'appli et réglages de la récupération automatique | `BLE`, `BG`, `mergeSamples` |
| 13 | `js/rapport.js` | Rapport de la semaine (écran + PDF) | `bins`, `perf` |
| 14 | `js/plus.js` | Sondes supplémentaires, fiche pièce, flux, plein écran, partage | `carte`, `geo` |
| 15 | `js/pac-calcul.js` | Calcul du pilotage de la PAC, sans affichage ni réseau (préfixe `pc`) : modèle par pièce relié à la chauffe, modèle du thermostat, test sur les jours passés, recherche du plan de consignes, modèle simplifié (`pcCalibrateRC`, 5 coefficients par pièce) et choix automatique du meilleur sur les jours non vus (`pcCalibrateBest`, épreuve fixe : 6 derniers jours en 3 fois 2 jours), erreur habituelle par tranche de 3 h retirée des prévisions (`pcLearnBias`), découpage du plan en consignes (`pcPlanSegments`). Testé par `tests/pac-calcul.mjs` | — `D.skip` écarte les jours d'absence de l'apprentissage et des épreuves. |
| 16 | `js/pac-plan.js` | Du modèle au plan, sans affichage ni réseau (préfixe `pp`), **partagé** entre l'appli et le recalcul appli fermée : horaires, tarif, température visée (`ppTarget` : confort du matin puis de la journée ; même courbe dans `PacPilot.goal`), dates Netatmo, pièces qui guident le plan (`ppGuide` : refus sans température récente), `ppBuild`, contexte confié au service (`ppContext`), `ppBackground`. Testé par `tests/pac-calcul.mjs` | `pc*` Aussi : absences (`absHist`, volets fermés = pas de soleil), kW de la PAC selon le froid (`ppPowerFit`, appris du Linky), plan précédent (`pl`) que le suivant ne change que si le gain dépasse 0,2 h ou 3 %. |
| 16 bis | `js/bilan-calcul.js` | Calculs du Bilan, sans affichage ni réseau (préfixe `bc`) : repère « heures de chauffe selon le froid, la veille et le soleil » des hivers passés, gain avec sa marge, usure, appoint, consommation de fond, prévision de la veille, absence. Testé par `tests/pac-calcul.mjs`. | rien |
| 17 | `js/chauffage.js` | Onglet Chauffage et Réglages › Chauffage : Netatmo (appels natifs `CapacitorHttp`, sans CORS), import de l'historique, état en direct, conseil 48 h (graphique zoomable avec curseur), envoi de la consigne au thermostat sur demande (`setroomthermpoint`, deux touchers), thermostat/consigne/chauffe superposés aux courbes des sondes, prévision 24 h reliée à la PAC, pilotage automatique (plan confié au service natif, ±1 °C du planning tant que le modèle est peu fiable), journal réel/prévu (`g5075.pacJour`) et suivi de l'apprentissage (`g5075.pacLearn`) | `bins`, `rooms`, `fcAt`, `fitCanvas`, `pc*`, `pp*` |
| 18 | `js/linky.js` | Réglages › Électricité et bas de l'onglet Chauffage : consommation du compteur Linky par demi-heure, lue chaque jour par Conso API (`conso.boris.sh`, service non officiel). **3 demandes par jour au plus**, sinon l'adresse IP est bloquée : ne pas ajouter de relance (règles en tête du fichier, `lkDue`) | `pacIsHc`, `pacSt.mem`, `fitCanvas`, `CapacitorHttp` |
| 19 | `js/simple.js` | Interface simplifiée (préfixe `sx`) : onglets Maison, Chauffage, Bilan (`#vSxMaison`, `#vSxChauf`, `#vSxBilan`), Réglages › Avancé qui ouvre les anciens écrans, alertes. `settings.ui = 'ancienne'` remet l'ancienne interface (**à retirer début février 2027**, avec `setView` et les écrans qui ne servent plus) ; `uiNew()` est dans le noyau. Réglages propres : `settings.sx` (humidité, kVA). `g5075.bcRef` : repère appris une seule fois avec l'historique Netatmo et l'API météo passée d'Open-Meteo ; `g5075.bcPil` : jours pilotés ; `g5075.bcNotif` : dernières notifications. Aucune demande Linky d'ici. | `bins`, `pacSt`, `lkDays`, `bc*`, `pp*` |

`fond.html` + `js/fond.js` : page à part, ouverte par `PacCalc` ; elle ne charge que `pac-calcul.js` et `pac-plan.js`, qui ne doivent donc jamais dépendre du reste de l'appli.

### Données

- **IndexedDB `govee-h5075`** (version 2) : `samples` (mesures brutes, 90 jours, index `ts`) et `q15` (sommes par quart d'heure, clé `[id, k]`, index `k`, 3 ans). Les valeurs stockées sont **brutes** : les corrections d'étalonnage (`meta[id].ot/oh`) s'appliquent à l'affichage.
- **IndexedDB `pac-netatmo`** (version 1) : magasin `m`, une ligne par demi-heure `{ ts, sc, tin, sp, on }` (température du thermostat, consigne, part du temps en chauffe). `ts` est le **début** de la demi-heure ronde ; Netatmo, lui, date au milieu (`ppNetatmoRows`). Les anciennes lignes sont recalées une fois (`pac.gridV`). Dans la sauvegarde (lignes `n`) depuis le 20/12/2026.
- **Identifiants Netatmo** : localStorage `pacNetatmo.cred`, hors du préfixe `g5075.` exprès, pour ne jamais partir dans un fichier de sauvegarde.
- **IndexedDB `linky`** (version 1) : magasin `m`, `{ ts, sc, w }` (début, durée, puissance moyenne en W). Dans la sauvegarde (lignes `l`).
- **Code Conso API** : localStorage `linky.cred` (il contient le numéro PRM) et `linky.st` (compteur de demandes), hors de la sauvegarde.
- **localStorage** : clés `g5075.*` (réglages, sondes, plan, calque, météo, notes, état des moyennes) et `gvSeen:*`. Toutes vont dans la sauvegarde, avec l'état du service (`diag` : version de l'APK, journal du pilotage), sans les identifiants.

### Règles pour le code nouveau

1. Un nouveau nom de premier niveau doit être unique dans **tous** les scripts (sinon : erreur au chargement, que le test de fumée détecte).
2. Un module qui appelle une fonction d'un module chargé **après** lui teste `typeof f === 'function'`. Les modules chargés avant peuvent être appelés directement.
3. Toute écriture de mesure passe par `mergeSamples` (ou `dbAdd` pour le direct), pour que les moyennes au quart d'heure restent justes.
4. Avant de pousser : `node tests/pac-calcul.mjs` et `node tests/smoke.mjs` (la CI les lance avant de construire l'APK).

## Suite prévue pour la structure (sans changement visible)

1. ✓ Filet de sécurité : test de fumée dans la CI, et ce document.
2. Sortir le noyau d'`index.html` dans `js/noyau.js` (stockage, sondes, Bluetooth), puis `js/courbes.js`.
3. Remplacer les appels croisés `typeof … === 'function'` par une liste d'abonnés (`onRender`, `onBoot`) que chaque module remplit.
4. Passer aux modules ES (`import` / `export`) quand les dépendances sont devenues explicites.
