package fr.govee.bg;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;

/** Widget « Températures » : une ligne par pièce, plus l'extérieur. */
public class GoveeWidget extends AppWidgetProvider {
    @Override
    public void onUpdate(Context c, AppWidgetManager m, int[] ids) {
        Widgets.render(c, m, ids, false);
    }
}
