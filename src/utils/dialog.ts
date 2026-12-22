// Boîtes de dialogue de l'app, affichées en feuille basse (DialogHost) au lieu des alertes
// système grises d'Android. Même appel qu'Alert.alert(titre, message, boutons), utilisable
// partout, y compris hors composant (export, sauvegarde).

export interface DialogButton {
  text: string;
  style?: 'default' | 'cancel' | 'destructive';
  onPress?: () => void;
}

export interface DialogRequest {
  title: string;
  message?: string;
  buttons: DialogButton[];
}

type DialogListener = (request: DialogRequest) => void;

let listener: DialogListener | null = null;
// Demandes faites avant que l'hôte soit monté (démarrage) : affichées dès qu'il l'est.
let waiting: DialogRequest[] = [];

/** Branche l'hôte d'affichage (DialogHost, monté une fois à la racine de l'app). */
export function registerDialogHost(l: DialogListener): () => void {
  listener = l;
  waiting.forEach(l);
  waiting = [];
  return () => {
    if (listener === l) listener = null;
  };
}

export function showDialog(title: string, message?: string, buttons?: DialogButton[]): void {
  const request: DialogRequest = { title, message, buttons: buttons && buttons.length > 0 ? buttons : [{ text: 'OK' }] };
  if (listener) listener(request);
  else waiting.push(request);
}
