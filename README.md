# Govee Suivi

Appli Android (Capacitor) de suivi en direct de thermomètres-hygromètres **Govee H5075** en Bluetooth.

L'appli écoute les annonces Bluetooth que chaque capteur diffuse toutes les 2 secondes environ. Elle ne se connecte pas aux capteurs, ce qui permet d'en suivre plusieurs en même temps sans compte Govee ni connexion internet.

## Fonctions

- **Météo extérieure** (Open-Meteo, sans clé) : bandeau avec température, humidité, vent, ensoleillement et prévisions 48 h ; courbe pointillée dans le graphique et pastille sur le plan. Historique comblé sur 90 jours. Commune réglable dans les Réglages (Montélier par défaut)
- **Carte de chaleur** sur le plan : interpolation entre les sondes, isothermes, valeur au doigt, carte d'incertitude avec suggestion d'emplacement d'une 5ᵉ sonde, flèches de gradient, classement des pièces, historique rejouable (24 h, 7 j ou plage choisie)
- **Modèle de la maison** : la carte suit les murs et les portes (ouvertes ou fermées, touchez-les), refroidit les zones près des murs extérieurs et des vitrages, réchauffe celles où le soleil entre ; **volets** ouverts ou fermés tous ensemble selon un scénario lié au lever et au coucher du soleil (décalages réglables, forçage manuel)
- **Analyses** : confort (diagramme température/humidité, score, heures hors confort), humidité (point de rosée, buée sur les vitrages, risque de moisissure, conseil d'aération par l'humidité absolue), événements détectés (fenêtre ouverte, pic d'humidité, chauffe, soleil) affichés sur la courbe, performance (constante de temps par pièce, déperditions en W/°C), degrés-jours et heures de chauffe, prévision 12 h avec test rétrospectif, comparatifs (pièces, semaines, jours, intérieur/extérieur, avant/après une note datée)
- **Couches d'affichage** sous la carte : maison, couleurs, isothermes, capteurs, températures, portes, volets, noms des pièces, gradient, soleil (taches de soleil selon la date, l'heure, la météo et les volets) ; portes et volets ouverts ou fermés d'un appui, ou par groupe (tous, façade, chambres, pièces de vie) ; bulles reliées au point exact de chaque sonde (température, humidité, tendance) ; boussole réglable et verrouillable
- **Modèle thermique** (Réglages) : schéma en coupe des paramètres du calcul (U des murs, Uw et facteur solaire des fenêtres, volets, porte d'entrée, freins des cloisons et des portes fermées, inertie, angles), tous modifiables, avec aperçu de la carte recalculé en direct et retour aux valeurs par défaut
- **Éditeur du plan** (Réglages) : murs extérieurs, pièces (nom, hauteur sous plafond, usage, chauffage, verrière), fenêtres (largeur, orientation, Uw, volet, allège), portes intérieures et extérieures, équipements de chauffage ; aimantation aux sommets, aux murs et à une grille de 5 cm ; annuler / rétablir ; export et import du calque SVG ; retour au plan d'origine
- **Sondes supplémentaires** (Positions conseillées) : choisir combien en ajouter (1 à 4) ; emplacements calculés là où la température varie le plus d'un point à l'autre sur 24 h, pondérés par l'usage des pièces
- **Fiche d'une pièce** au toucher : moyenne, min et max estimés, écart à la consigne, surface et volume, sondes, ouvertures, échanges avec l'extérieur, effet des occupants (hausse d'humidité nocturne), alertes
- **Modes de carte** : températures, écart à la consigne (réglable), humidité relative avec risque de buée sur les vitrages, incertitude ; couches **flux de chaleur** (portes, vitrages, soleil, bilan par pièce) et **alertes** (capteur muet, pile faible, chute rapide, humidité)
- **Plein écran paysage** (Fold), **deux moments côte à côte**, **partage d'une image** de la carte, options et légende repliables ; **étalonnage automatique** des freins du modèle sur les mesures (Modèle thermique)
- **Sondes numérotées** : une pastille numérotée marque le point exact de chaque sonde (même numéro dans sa bulle et dans les positions conseillées) ; cadenas ouvert, on la fait glisser, ou on glisse la bulle
- **Zoom des graphiques** (températures et analyses) : pincement horizontal pour le temps, vertical pour les valeurs, deux doigts pour se déplacer, double toucher pour revenir ; molette (Maj + molette pour l'axe vertical) sur ordinateur
- **Trace fantôme** dans le diagramme de confort : chemin de chaque pièce qui s'estompe avec l'âge (6 h, 24 h, 3 j ou 7 j)
- **Positions conseillées sur les murs** : chaque emplacement proposé (sondes actuelles et supplémentaires) est sur une cloison où fixer la sonde, loin des portes, des fenêtres et des angles de murs extérieurs, avec le mur indiqué
- **Pas des isothermes** au choix : 0,1, 0,3 ou 0,5 °C ; **zoom sur la carte** (pincement, boutons － ＋, Ctrl + molette) avec carte redessinée nette et bulles de taille constante
- **Alertes** sur le téléphone, appli fermée (service d'arrière-plan) : chute rapide de température, capteur muet, pile faible, nuit silencieuse sans son ; réglages dans Réglages
- **Électricité** : consommation du compteur Linky par demi-heure, récupérée chaque jour par [Conso API](https://conso.boris.sh/) (service non officiel, code personnel saisi dans Réglages › Électricité), à côté des heures creuses et de la chauffe de la PAC
- **Widgets** Android « Températures » et « Carte » (mini-carte de chaleur), utilisables sur l'écran de couverture du Fold
- **Rapport de la semaine** (panneau Analyses) : synthèse, carte, courbe, tableau par pièce, partage en PDF
- **Positions conseillées** des sondes (carte d'incertitude) et règles de pose ; **sondes déplaçables** à la main sur le plan (cadenas verrouillé / déverrouillé)
- Cartes en direct : température, humidité, point de rosée, tendance sur 10 min, batterie, signal
- Graphique (température, humidité ou point de rosée) sur 15 min, 1 h, 6 h, 24 h ou 7 j
- Statistiques min, moyenne et max par capteur, et écart entre capteurs
- Noms personnalisés et correction d'étalonnage par capteur
- **Plan interactif** : image de ton logement, capteurs déplaçables avec température en direct ; toucher un capteur ouvre sa fiche (graphique 24 h, stats)
- **Enregistrement en arrière-plan** (service Android) : continue écran éteint et appli fermée, relancé au démarrage du téléphone
- **Import CSV Govee Home** pour combler les périodes sans mesure
- Historique local de 90 jours, export CSV par le menu de partage Android
- Écran maintenu allumé (réglable)

## Installer l'APK

À chaque push sur `main`, GitHub Actions compile l'APK et le publie dans la release **latest** :

`https://github.com/<compte>/<dépôt>/releases/latest`

Télécharge `govee-suivi.apk` sur le téléphone et installe-le en autorisant les sources inconnues. Au premier lancement, accepte les autorisations Bluetooth et de localisation.

## Utilisation

1. Les capteurs à portée apparaissent sous « Détectés à proximité ».
2. Appuie sur « Suivre » pour chacun, ou sur « Tout suivre ».
3. Renomme chaque capteur avec le bouton ⋯ de sa carte.

## Limites

- Sans l'option « Enregistrer en arrière-plan », l'écoute se met en pause quand l'appli passe en arrière-plan.
- Avec l'option, désactive l'économie de batterie pour l'appli (bouton dans les Réglages), sinon Samsung peut couper le service.
- C'est un APK de débogage, non signé pour le Play Store.

## Structure

- `www/index.html` : toute l'appli, en un seul fichier
- `capacitor.config.json` : configuration Capacitor
- `plugins/govee-bg/` : service Android natif d'enregistrement en arrière-plan (Java)
- `.github/workflows/build-apk.yml` : compilation automatique de l'APK
