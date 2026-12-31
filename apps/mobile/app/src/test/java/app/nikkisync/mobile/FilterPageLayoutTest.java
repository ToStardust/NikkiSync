package app.nikkisync.mobile;

import android.view.*;
import android.widget.*;
import app.nikkisync.mobile.model.Models.AssetSummary;
import app.nikkisync.mobile.ui.chrome.ChromeHost;
import app.nikkisync.mobile.ui.SavedFilterSheet;
import java.lang.reflect.*;
import java.util.*;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class) @Config(sdk=35)
@org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
public class FilterPageLayoutTest {
    private org.robolectric.android.controller.ActivityController<MainActivity> controller;
    private MainActivity touchActivity()throws Exception{
        // Touch dispatch needs an attached window for View.post(performClick).
        controller=Robolectric.buildActivity(MainActivity.class).setup().visible();
        MainActivity a=controller.get();
        var scale=android.animation.ValueAnimator.class.getDeclaredMethod("setDurationScale",float.class);
        scale.setAccessible(true);scale.invoke(null,1f);
        a.navigationHost().close();
        var loader=MainActivity.class.getDeclaredField("imageLoader");loader.setAccessible(true);
        loader.set(a,new app.nikkisync.mobile.media.ImageLoader(a));
        call(a,"buildUi");
        return a;
    }
    private static void touch(View view,long down,int action,int x,int y){
        MotionEvent event=MotionEvent.obtain(down,android.os.SystemClock.uptimeMillis(),action,x,y,0);
        try{view.dispatchTouchEvent(event);}finally{event.recycle();}
    }
    private static void tap(View view,android.graphics.Rect hit){
        long down=android.os.SystemClock.uptimeMillis();
        touch(view,down,MotionEvent.ACTION_DOWN,hit.centerX(),hit.centerY());
        touch(view,down,MotionEvent.ACTION_UP,hit.centerX(),hit.centerY());
        Shadows.shadowOf(android.os.Looper.getMainLooper()).idle();
    }
    private static void settleWindow(){
        Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(750));
    }
    private static app.nikkisync.mobile.ui.GalleryAdapter longPressFirst(MainActivity a)throws Exception{
        var adapter=(app.nikkisync.mobile.ui.GalleryAdapter)get(a,"adapter");
        var grid=(androidx.recyclerview.widget.RecyclerView)get(a,"galleryList");
        adapter.setItems(List.of(versionPhoto("one","1001","2.11","explicit"),versionPhoto("two","1001","2.11","explicit")));
        call(a,"updateSelection");settleWindow();
        var host=a.navigationHost();
        var tile=bounds(grid.findViewHolderForAdapterPosition(1).itemView,host);
        long down=android.os.SystemClock.uptimeMillis();
        touch(host,down,MotionEvent.ACTION_DOWN,tile.centerX(),tile.centerY());
        Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(ViewConfiguration.getLongPressTimeout()+150));
        touch(host,down,MotionEvent.ACTION_UP,tile.centerX(),tile.centerY());
        settleWindow();
        assertEquals(1,adapter.selectedCount());
        return adapter;
    }

    private static app.nikkisync.mobile.ui.chrome.PhotoViewerPage previewSecond(MainActivity a)throws Exception{
        var host=a.navigationHost();
        var grid=(androidx.recyclerview.widget.RecyclerView)get(a,"galleryList");
        var photo=bounds(grid.findViewHolderForAdapterPosition(2).itemView,host);
        // Keep clear of the bottom-right 48dp selection target on small screens.
        photo.right=photo.centerX();photo.bottom=photo.centerY();
        tap(host,photo);
        settleWindow();
        assertEquals("preview at "+photo+", selected="+((app.nikkisync.mobile.ui.GalleryAdapter)grid.getAdapter()).selectedCount(),1,host.overlayCount());
        return (app.nikkisync.mobile.ui.chrome.PhotoViewerPage)host.getChildAt(host.getChildCount()-1);
    }

    @Test public void cancelDuringVisibleGalleryReturnFinishesOnePreviewAndClearsOnce()throws Exception{
        MainActivity a=touchActivity();
        try{
            var adapter=longPressFirst(a);
            var host=a.navigationHost();
            var cancel=bounds((View)get(a,"selectModeButton"),host);
            var preview=previewSecond(a);
            assertEquals(1,adapter.selectedCount());
            a.getOnBackPressedDispatcher().onBackPressed();
            var animation=(android.animation.ValueAnimator)get(host,"animation");
            animation.pause();animation.setCurrentPlayTime(160);
            assertTrue(preview.getReveal()<.2f);assertTrue(host.hasOverlay());
            tap(host,cancel);
            assertFalse("the fading viewer must not eat cancel",adapter.isPicking());
            assertEquals(0,adapter.selectedCount());assertFalse(host.hasOverlay());
            settleWindow();
            assertFalse(host.hasOverlay());assertTrue(((Map<?,?>)get(a,"viewerConnections")).isEmpty());
            assertEquals(View.VISIBLE,((View)get(a,"navigationDock")).getVisibility());
        }finally{close(a);}
    }

    @Test public void repeatedCancelDoesNotOpenAnEmptyBatch()throws Exception{
        MainActivity a=touchActivity();
        try{
            var adapter=longPressFirst(a);
            var host=a.navigationHost();
            var button=(Button)get(a,"selectModeButton");
            var hit=bounds(button,host);
            tap(host,hit);assertFalse("first tap exits",adapter.isPicking());
            Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(65));
            assertEquals(hit,bounds(button,host));
            tap(host,hit);assertFalse("a second tap must not re-enter",adapter.isPicking());
            settleWindow();tap(host,bounds(button,host));assertTrue("later selection works",adapter.isPicking());
            tap(host,bounds(button,host));assertFalse("immediate cancel is allowed",adapter.isPicking());
            button.performClick();assertTrue("independent accessibility click still works",adapter.isPicking());
        }finally{close(a);}
    }

    @Test public void repeatedPreviewReturnAndCancelledTouchesKeepGalleryInteractionStable()throws Exception{
        MainActivity a=touchActivity();
        try{
            var host=a.navigationHost();
            var button=(Button)get(a,"selectModeButton");
            for(int i=0;i<12;i++){
                var adapter=longPressFirst(a);
                var picked=adapter.selectedItems();
                var preview=previewSecond(a);
                if(i%2==0)a.getOnBackPressedDispatcher().onBackPressed();
                else tap(host,bounds(findButton(preview,"关闭"),host));
                // Freeze a system Back frame before idling. A toolbar click can
                // already have run the animator to completion on the test looper.
                if(i%4==0){
                    var animation=(android.animation.ValueAnimator)get(host,"animation");
                    assertNotNull("system Back animation on cycle "+i,animation);
                    animation.pause();animation.setCurrentPlayTime(180);
                }else settleWindow();
                assertEquals(picked,adapter.selectedItems());
                var hit=bounds(button,host);
                long down=android.os.SystemClock.uptimeMillis();
                touch(host,down,MotionEvent.ACTION_DOWN,hit.centerX(),hit.centerY());
                touch(host,down,MotionEvent.ACTION_CANCEL,hit.centerX(),hit.centerY());
                assertFalse(host.hasOverlay());
                assertEquals("a cancelled touch cannot clear picks",picked,adapter.selectedItems());
                tap(host,hit);assertFalse("cancel on cycle "+i,adapter.isPicking());
                tap(host,hit);assertFalse("repeat on cycle "+i,adapter.isPicking());
                assertEquals(View.GONE,((View)get(a,"selectionBar")).getVisibility());
                assertEquals(View.VISIBLE,((View)get(a,"navigationDock")).getVisibility());
                assertTrue(((Map<?,?>)get(a,"viewerConnections")).isEmpty());
            }
        }finally{close(a);}
    }

    @Test public void uncommittedOrCoveredPreviewAndOtherTargetsNeverCancelTheBatch()throws Exception{
        MainActivity a=touchActivity();
        try{
            var adapter=longPressFirst(a);
            var host=a.navigationHost();
            var cancel=bounds((View)get(a,"selectModeButton"),host);
            var preview=previewSecond(a);
            host.progress(.95f);
            long down=android.os.SystemClock.uptimeMillis();
            touch(host,down,MotionEvent.ACTION_DOWN,cancel.centerX(),cancel.centerY());
            touch(host,down,MotionEvent.ACTION_CANCEL,cancel.centerX(),cancel.centerY());
            assertEquals(1,adapter.selectedCount());assertTrue(host.hasOverlay());
            host.cancel();settleWindow();
            host.showSheet(new View(a));settleWindow();host.commit();tap(host,cancel);
            assertEquals(1,adapter.selectedCount());settleWindow();assertEquals(1,host.overlayCount());
            preview.dismiss();
            var animation=(android.animation.ValueAnimator)get(host,"animation");
            animation.pause();animation.setCurrentPlayTime(15);tap(host,cancel);
            assertEquals(1,adapter.selectedCount());assertTrue("early closing gesture",host.hasOverlay());
            animation.setCurrentPlayTime(160);
            tap(host,bounds((View)get(a,"saveButton"),host));
            tap(host,bounds((View)get(a,"deleteSelected"),host));
            assertTrue(host.hasOverlay());assertEquals(1,adapter.selectedCount());
            animation.end();settleWindow();assertFalse(host.hasOverlay());assertEquals(1,adapter.selectedCount());
        }finally{close(a);}
    }

    @Test public void galleryRowMeasuresBothInsetsBeforeFirstLayoutAndAfterResize() {
        var context=RuntimeEnvironment.getApplication();
        var grid=new androidx.recyclerview.widget.RecyclerView(context);
        grid.setLayoutManager(new androidx.recyclerview.widget.GridLayoutManager(context,3));
        View search=new View(context),selection=new View(context);
        var row=new app.nikkisync.mobile.ui.GalleryActionRow(grid,search,selection);
        int gutter=Math.round(4*context.getResources().getDisplayMetrics().density);
        for(int left:new int[]{46,96}){
            grid.setPadding(left,150,46,120);
            // The grid's layout callback propagates late insets even at the same window width.
            if(left==96){
                grid.measure(exact(1220),exact(2656));grid.layout(0,0,1220,2656);
            }
            row.measure(exact(1220),exact(182));row.layout(0,0,1220,182);
            for(View child:new View[]{search,selection}){
                assertEquals(left+gutter,child.getLeft());
                assertEquals(1220-46-gutter,child.getRight());
            }
        }
    }

    @Test public void scrollingSearchAndPickingPreservePhotoAnchorAndOnlyOneDock() throws Exception {
        MainActivity a=activity();
        try {
            var adapter=(app.nikkisync.mobile.ui.GalleryAdapter)get(a,"adapter");
            var grid=(androidx.recyclerview.widget.RecyclerView)get(a,"galleryList");
            List<AssetSummary> photos=new ArrayList<>();
            for(int n=0;n<90;n++)photos.add(versionPhoto("demo"+n,"1001","2.11","explicit"));
            adapter.setItems(photos);call(a,"updateSelection");top(a);
            View search=(View)get(a,"gallerySearchActions"),slot=(View)search.getParent();
            Button pick=(Button)get(a,"selectModeButton");
            View nav=(View)get(a,"navigationDock"),batch=(View)get(a,"selectionBar");
            assertEquals(View.VISIBLE,slot.getVisibility());
            assertTrue(bounds(search,a.navigationHost()).bottom<=bounds(grid.getChildAt(0),a.navigationHost()).top);
            assertTrue(pick.getHeight()>=dp(a,48));
            int dockTop=bounds(nav,a.navigationHost()).top;
            grid.scrollBy(0,dp(a,630));top(a);
            assertEquals(View.INVISIBLE,slot.getVisibility());
            int pos=((androidx.recyclerview.widget.GridLayoutManager)grid.getLayoutManager()).findFirstVisibleItemPosition();
            int y=grid.getLayoutManager().findViewByPosition(pos).getTop();
            pick.performClick();top(a);
            assertTrue(adapter.isPicking());assertEquals(0,adapter.selectedCount());
            assertEquals(View.GONE,nav.getVisibility());assertEquals(View.VISIBLE,batch.getVisibility());
            assertEquals(dockTop,bounds(batch,a.navigationHost()).top);
            assertFalse(((Button)get(a,"saveButton")).isEnabled());
            assertFalse(((Button)get(a,"deleteSelected")).isEnabled());
            adapter.toggle(photos.get(21));call(a,"updateSelection");top(a);
            assertTrue(((Button)get(a,"saveButton")).isEnabled());
            assertEquals("已选 1 张",((TextView)get(a,"titleLabel")).getText().toString());
            assertEquals(y,grid.getLayoutManager().findViewByPosition(pos).getTop());
            ((View)get(a,"clearPicks")).performClick();
            assertTrue(adapter.isPicking());assertEquals(0,adapter.selectedCount());
            var back=(androidx.activity.OnBackPressedCallback)get(a,"leaveSelection");
            assertTrue(back.isEnabled());back.handleOnBackPressed();top(a);
            assertFalse(back.isEnabled());assertFalse(adapter.isPicking());assertEquals(View.VISIBLE,nav.getVisibility());
            assertEquals(View.GONE,batch.getVisibility());
            assertEquals(y,grid.getLayoutManager().findViewByPosition(pos).getTop());
            ((View)get(a,"titleLabel")).performClick();top(a);
            assertEquals(View.VISIBLE,slot.getVisibility());
            assertEquals(View.VISIBLE,search.getVisibility());
        }finally{close(a);}
    }

    @Test public void pairedComputerDrawerKeepsRefreshTroubleshootingAndRescanSeparate() throws Exception {
        MainActivity a=activity();
        try {
            call(a,"showComputerActions");View drawer=top(a);
            assertNotNull(findButton(drawer,"刷新图库"));assertNotNull(findButton(drawer,"连接自查"));
            assertNotNull(findButton(drawer,"扫码配对电脑"));
            call(a,"showComputerActions");assertEquals(1,a.navigationHost().overlayCount());
            findButton(drawer,"取消").performClick();top(a);
            assertEquals(0,a.navigationHost().overlayCount());
            call(a,"showComputerActions");assertNotNull(findButton(top(a),"刷新图库"));
        }finally{close(a);}
    }

    @Test public void searchAndFilterShareOneRowAndLeaveProgressRoomOnSmallPhones() throws Exception {
        MainActivity activity=activity();
        try {
            Button search=(Button)get(activity,"searchButton"),filter=(Button)get(activity,"galleryFilterButton");
            assertSame("search and filter must share a capsule row",search.getParent(),filter.getParent());
            View row=(View)search.getParent();
            for(int width:new int[]{320,360}){
                int pixels=dp(activity,width-36);row.measure(exact(pixels),exact(dp(activity,48)));row.layout(0,0,pixels,dp(activity,48));
                assertTrue(search.getWidth()>filter.getWidth());assertTrue(filter.getWidth()>=dp(activity,64));
                assertTrue(filter.getLeft()>=search.getRight());
                TextView count=(TextView)get(activity,"countLabel");count.setText("已同步 194 张 · 已缓存 194 张");
                View meta=(View)get(activity,"galleryMeta");meta.measure(exact(pixels),View.MeasureSpec.makeMeasureSpec(dp(activity,100),View.MeasureSpec.AT_MOST));meta.layout(0,0,pixels,meta.getMeasuredHeight());
                assertEquals(1,count.getLineCount());
            }
            Method tab=MainActivity.class.getDeclaredMethod("switchTab",int.class);tab.setAccessible(true);tab.invoke(activity,1);
            assertEquals(View.GONE,row.getVisibility());
        } finally {close(activity);}
    }

    @Test public void folderChoicesExpandInsideOneBottomDrawerWithSpacingAndDraftSelection() throws Exception {
        MainActivity activity=activity();
        try {
            String oldPath="D:\\OldGame\\X6Game\\Saved\\GamePlayPhotos\\1001";
            String newPath="D:\\NewGame\\X6Game\\Saved\\GamePlayPhotos\\1001";
            List<AssetSummary> assets=(List<AssetSummary>)get(activity,"assets");
            assets.add(photo("old",oldPath));assets.add(photo("new",newPath));
            call(activity,"showGalleryFilterSheet");View page=top(activity);
            assertFalse("filters should slide up instead of opening a page",page instanceof ChromeHost);
            View drawer=findType(page,SavedFilterSheet.class);assertNotNull(drawer);assertTrue("drawer leaves the gallery visible above",drawer.getHeight()<page.getHeight());
            renderProof(activity.navigationHost(),"filter-drawer");
            assertNull("native spinner popups must not cover the page",findType(page,Spinner.class));
            View folders=page.findViewWithTag("source-folder");assertNotNull(folders);folders.performClick();
            View picker=top(activity);assertSame(page,picker);assertEquals(1,activity.navigationHost().overlayCount());
            renderProof(activity.navigationHost(),"folder-drawer");
            assertNotNull(findText(picker,"OldGame"));assertNotNull(findText(picker,"NewGame"));
            View old=picker.findViewWithTag(oldPath);assertNotNull(old);
            View newer=picker.findViewWithTag(newPath);assertNotNull(newer);
            android.widget.ScrollView scroll=(android.widget.ScrollView)get(drawer,"scrolling");String geometry="source choices: scroll="+scroll.getScrollY()+", content="+scroll.getChildAt(0).getHeight()+", viewport="+scroll.getHeight();
            // The headless Activity's outer decor is unmeasured; compare the real navigation-local clips.
            android.graphics.Rect a=bounds(old,activity.navigationHost()),b=bounds(newer,activity.navigationHost()),clip=bounds(scroll,activity.navigationHost());
            clip.intersect(bounds((View)old.getParent().getParent(),activity.navigationHost()));
            assertTrue(geometry+", row="+a+", clip="+clip,android.graphics.Rect.intersects(a,clip));assertTrue(geometry+", row="+b+", clip="+clip,android.graphics.Rect.intersects(b,clip));
            assertTrue("folder cards need breathing room",Math.abs(a.top-b.top)>=Math.min(old.getHeight(),newer.getHeight())+dp(activity,8));
            assertTrue("long paths must wrap to the drawer width",old.getWidth()<=drawer.getWidth()-dp(activity,36));
            TextView path=findText(old,"OldGame");path.performClick();assertEquals(oldPath,path.getText().toString());path.performLongClick();
            var clipboard=(android.content.ClipboardManager)activity.getSystemService(android.content.Context.CLIPBOARD_SERVICE);assertEquals(oldPath,clipboard.getPrimaryClip().getItemAt(0).getText().toString());
            old.performClick();
            assertNull("choosing a source remains a draft",get(activity,"galleryFolder"));
            assertEquals(1,activity.navigationHost().overlayCount());
            findButton(top(activity),"应用").performClick();assertEquals(oldPath,get(activity,"galleryFolder"));
        } finally {close(activity);}
    }

    @Test public void versionFilterCombinesWithSourcesAndKeepsDraftUntilApply() throws Exception {
        MainActivity activity=activity();
        try {
            List<AssetSummary> assets=(List<AssetSummary>)get(activity,"assets");
            assets.add(versionPhoto("inferred","1001"," v2.11 ","inferred"));
            assets.add(versionPhoto("explicit","1002","2.11","explicit"));
            assets.add(versionPhoto("older","1001","2.9","explicit"));
            assets.add(versionPhoto("unknown","1001",null,null));
            call(activity,"showGalleryFilterSheet");
            View page=top(activity);
            Button apply=findButton(page,"应用");
            assertEquals(Gravity.CENTER,apply.getGravity());
            assertEquals(android.graphics.Color.WHITE,apply.getCurrentTextColor());
            assertTrue(apply.getBackground() instanceof android.graphics.drawable.RippleDrawable);
            assertTrue(apply.getHeight()>=dp(activity,48));
            var drawer=findType(page,SavedFilterSheet.class);
            var scroll=(ScrollView)get(drawer,"scrolling");
            assertTrue(bounds(scroll,activity.navigationHost()).contains(bounds(page.findViewWithTag("source-folder"),activity.navigationHost())));
            View versions=page.findViewWithTag("source-version");
            assertNotNull(versions);
            versions.performClick();
            assertNotNull(findText(top(activity),"2.11 版本 · 2 张"));
            renderProof(activity.navigationHost(),"version-drawer");
            top(activity).findViewWithTag("2.11").performClick();
            findButton(top(activity),"取消").performClick();
            assertEquals(4,filtered(activity).size());
            call(activity,"showGalleryFilterSheet");
            top(activity).findViewWithTag("source-version").performClick();
            top(activity).findViewWithTag("2.11").performClick();
            top(activity).findViewWithTag("source-uid").performClick();
            top(activity).findViewWithTag("1001").performClick();
            findButton(top(activity),"应用").performClick();
            assertEquals(List.of("inferred"),filtered(activity).stream().map(AssetSummary::assetId).toList());
            call(activity,"showGalleryFilterSheet");
            findButton(top(activity),"重置").performClick();
            top(activity).findViewWithTag("source-version").performClick();
            top(activity).findViewWithTag("__unknown__").performClick();
            findButton(top(activity),"应用").performClick();
            assertEquals(List.of("unknown"),filtered(activity).stream().map(AssetSummary::assetId).toList());
        } finally {close(activity);}
    }

    private static AssetSummary versionPhoto(String id,String uid,String version,String source){
        return new AssetSummary(id,"photo","ready","2026-10-27T01:00:00Z",uid,1,100,200,false,false,null,"r",version,source);
    }
    @SuppressWarnings("unchecked")
    private static List<AssetSummary> filtered(MainActivity activity)throws Exception{
        Method method=MainActivity.class.getDeclaredMethod("filteredGallery");
        method.setAccessible(true);
        return (List<AssetSummary>)method.invoke(activity);
    }

    private static AssetSummary photo(String id,String folder){return new AssetSummary(id,"photo","ready","2026-10-27T01:00:00Z","1001",1,100,200,false,false,null,"r",null,null).withSource(folder+"\\photo.jpeg",folder,123L);}
    private static MainActivity activity()throws Exception{MainActivity a=Robolectric.buildActivity(MainActivity.class).get();call(a,"buildUi");return a;}
    private void close(MainActivity a)throws Exception{
        if(controller!=null){
            controller.pause().stop().destroy();
            return;
        }
        a.navigationHost().close();
        for(String name:new String[]{"io","organizerIo","organizerNetworkIo"})((java.util.concurrent.ExecutorService)get(a,name)).shutdownNow();
    }
    private static View top(MainActivity a){ViewGroup nav=a.navigationHost();for(int i=0;i<5;i++){nav.measure(exact(dp(a,360)),exact(dp(a,800)));nav.layout(0,0,dp(a,360),dp(a,800));globalLayout(nav);Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(250));}return nav.getChildAt(nav.getChildCount()-1);}
    // These manually built, unattached views have separate observers; a real ViewRoot dispatches the shared observer.
    private static void globalLayout(View view){view.getViewTreeObserver().dispatchOnGlobalLayout();if(view instanceof ViewGroup group)for(int i=0;i<group.getChildCount();i++)globalLayout(group.getChildAt(i));}
    private static void renderProof(View page,String name)throws Exception{var bitmap=android.graphics.Bitmap.createBitmap(page.getWidth(),page.getHeight(),android.graphics.Bitmap.Config.ARGB_8888);page.draw(new android.graphics.Canvas(bitmap));var directory=new java.io.File("build/reports/filter-ui");assertTrue(directory.isDirectory()||directory.mkdirs());try(var stream=new java.io.FileOutputStream(new java.io.File(directory,name+".png"))){assertTrue(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG,100,stream));}bitmap.recycle();}
    private static int exact(int n){return View.MeasureSpec.makeMeasureSpec(n,View.MeasureSpec.EXACTLY);}
    private static android.graphics.Rect bounds(View view,ViewGroup root){var rect=new android.graphics.Rect();view.getDrawingRect(rect);root.offsetDescendantRectToMyCoords(view,rect);return rect;}
    private static int dp(MainActivity a,int n){return Math.round(n*a.getResources().getDisplayMetrics().density);}
    private static Object get(Object o,String key)throws Exception{Field f=o.getClass().getDeclaredField(key);f.setAccessible(true);return f.get(o);}
    private static void call(Object o,String key)throws Exception{Method m=o.getClass().getDeclaredMethod(key);m.setAccessible(true);m.invoke(o);}
    private static View findType(View v,Class<?> type){if(type.isInstance(v))return v;if(v instanceof ViewGroup g)for(int i=0;i<g.getChildCount();i++){View found=findType(g.getChildAt(i),type);if(found!=null)return found;}return null;}
    private static TextView findText(View v,String text){if(v instanceof TextView t&&t.getText().toString().contains(text))return t;if(v instanceof ViewGroup g)for(int i=0;i<g.getChildCount();i++){TextView found=findText(g.getChildAt(i),text);if(found!=null)return found;}return null;}
    private static Button findButton(View v,String text){if(v instanceof Button b&&b.getText().toString().equals(text))return b;if(v instanceof ViewGroup g)for(int i=0;i<g.getChildCount();i++){Button found=findButton(g.getChildAt(i),text);if(found!=null)return found;}return null;}
}
